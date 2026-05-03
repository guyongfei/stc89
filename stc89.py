#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
精简版 STC89 ISP，流程对齐 stcgal Stc89Protocol（连接 / 握手 / 擦除 / 写入 / 写选项 / 断开）。
依赖: pyserial
用法:
  python stc89.py -p COM3 -b 19200 "main.ihx"
  python stc89.py -p COM3 -b 19200 -e
"""

from __future__ import annotations

import argparse
import codecs
import os
import struct
import sys
import time

import serial


def _repo_version() -> str:
    root = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(root, "version.txt")
    try:
        with open(path, encoding="utf-8") as f:
            v = f.read().strip()
        return v if v else "0.0.0"
    except OSError:
        return "dev"


__version__ = _repo_version()

PACKET_START = b"\x46\xb9"
PACKET_END = b"\x16"
PACKET_MCU = b"\x68"
PACKET_HOST = b"\x6a"

PROGRAM_BLOCKSIZE = 128

# stcgal models.py：magic -> (名称, 代码区字节, EEPROM 字节)
MCU_BY_MAGIC: dict[int, tuple[str, int, int]] = {
    0xF001: ("STC89C51RC/LE51RC", 4096, 10240),
    0xF002: ("STC89C52RC/LE52RC", 8192, 6144),
    0xF004: ("STC89C53RC/LE53RC", 14336, 0),
    0xF006: ("STC89C06RC/LE06RC", 6144, 8192),
    0xF007: ("STC89C07RC/LE07RC", 7168, 7168),
    0xF00A: ("STC89C10RC/LE10RC", 10240, 4096),
    0xF00C: ("STC89C12RC/LE12RC", 12288, 2048),
}


class StcFramingError(Exception):
    pass


class StcProtocolError(Exception):
    pass


def _hex(data: bytes) -> str:
    return " ".join(f"{b:02X}" for b in data)


# --- 精简 Intel HEX（与 stcgal ihex.IHex 行为一致，仅保留烧写所需）---


class _MiniIHex:
    def __init__(self) -> None:
        self.areas: dict[int, bytes] = {}
        self.mode = 8
        self.linearBaseAddress = 0

    @staticmethod
    def _checksum(line: bytes) -> int:
        return (-sum(line)) & 0xFF

    def parse_line(self, rawline: bytes) -> tuple[int, int, bytes]:
        if rawline[:1] != b":":
            raise ValueError("Invalid line start")
        try:
            line = codecs.decode(rawline[1:], "hex_codec")
        except ValueError as e:
            raise ValueError("Invalid hex data") from e
        length, addr, line_type = struct.unpack(">BHB", line[:4])
        dataend = length + 4
        data = line[4:dataend]
        if line[dataend] != self._checksum(line[:dataend]):
            raise ValueError("Checksum mismatch")
        return line_type, addr, data

    def insert_data(self, istart: int, idata: bytes) -> None:
        iend = istart + len(idata)
        area_start = None
        for start, blob in self.areas.items():
            end = start + len(blob)
            if istart >= start and istart <= end:
                area_start = start
                break
        if area_start is None:
            self.areas[istart] = idata
            return
        blob = self.areas[area_start]
        self.areas[area_start] = (
            blob[: istart - area_start] + idata + blob[iend - area_start :]
        )

    def extract_data(self, start: int = 0) -> bytes:
        result = bytearray()
        for addr, data in self.areas.items():
            if addr < start:
                continue
            if len(result) < (addr - start):
                gap = addr - start - len(result)
                result[len(result) : addr - start] = bytes(gap)
            result[addr - start : addr - start + len(data)] = data
        return bytes(result)

    @classmethod
    def read_file(cls, path: str) -> "_MiniIHex":
        obj = cls()
        with open(path, "rb") as f:
            for raw in f:
                raw = raw.strip()
                if not raw:
                    continue
                t, a, d = obj.parse_line(raw)
                if t == 0x00:
                    obj.insert_data(a, d)
                elif t == 0x01:
                    break
                elif t == 0x02:
                    obj.mode = 16
                    obj.linearBaseAddress = struct.unpack(">H", d[0:2])[0] << 4
                elif t == 0x03:
                    obj.mode = 16
                elif t == 0x04:
                    obj.mode = 32
                    obj.linearBaseAddress = struct.unpack(">H", d[0:2])[0] << 16
                elif t == 0x05:
                    obj.mode = 32
                else:
                    raise ValueError("Unsupported record type %02X" % t)
        return obj


def load_code_image(path: str) -> bytes:
    low = path.lower()
    if low.endswith((".hex", ".ihx", ".ihex")):
        ihx = _MiniIHex.read_file(path)
        data = ihx.extract_data(0)
        print("%d bytes (Intel HEX)" % len(data))
        return data
    with open(path, "rb") as f:
        data = f.read()
    print("%d bytes (binary)" % len(data))
    return data


class Stc89ISP:
    def __init__(
        self,
        port: str,
        baud_handshake: int,
        baud_transfer: int,
        debug: bool = False,
    ):
        self.port = port
        self.baud_handshake = baud_handshake
        self.baud_transfer = baud_transfer
        self.debug = debug
        self.ser: serial.Serial | None = None
        self.status_packet: bytes | None = None
        self.mcu_magic = 0
        self.mcu_clock_hz = 0.0
        self.mcu_bsl_version = ""
        self.model_name = ""
        self.code_size = 0
        self.eeprom_size = 0
        self.msr = 0
        self.cpu_6t = False

    def _dump(self, data: bytes, receive: bool) -> None:
        if self.debug:
            print(
                ("%s Packet data: %s" % (("<-" if receive else "->"), _hex(data))),
                file=sys.stderr,
            )

    def _read_exact(self, n: int) -> bytes:
        assert self.ser is not None
        buf = self.ser.read(n)
        if len(buf) != n:
            raise serial.SerialTimeoutException("read timeout")
        return buf

    def _extract_payload_stc89(self, packet: bytes) -> bytes:
        if packet[-1] != PACKET_END[0]:
            self._dump(packet, True)
            raise StcFramingError("incorrect frame end")
        csum_rx = packet[-2]
        csum_calc = sum(packet[2:-2]) & 0xFF
        if csum_rx != csum_calc:
            self._dump(packet, True)
            raise StcFramingError("packet checksum mismatch")
        body = packet[5:-1]
        return body[:-1]

    def read_packet(self) -> bytes:
        assert self.ser is not None
        packet = self._read_exact(1)
        if packet[0] == PACKET_MCU[0]:
            packet = PACKET_START + PACKET_MCU
        else:
            if packet[0] != PACKET_START[0]:
                self._dump(packet, True)
                raise StcFramingError("incorrect frame start")
            packet += self._read_exact(1)
            if packet[1] != PACKET_START[1]:
                self._dump(packet, True)
                raise StcFramingError("incorrect frame start")
            packet += self._read_exact(1)
            if packet[2] != PACKET_MCU[0]:
                self._dump(packet, True)
                raise StcFramingError("incorrect packet direction magic")
        packet += self._read_exact(2)
        packet_len, = struct.unpack(">H", packet[3:5])
        packet += self._read_exact(packet_len - 3)
        payload = self._extract_payload_stc89(packet)
        self._dump(packet, True)
        return payload

    def write_packet(self, packet_data: bytes) -> None:
        assert self.ser is not None
        pkt = bytearray()
        pkt += PACKET_START
        pkt += PACKET_HOST
        pkt += struct.pack(">H", len(packet_data) + 5)
        pkt += packet_data
        pkt.append(sum(pkt[2:]) & 0xFF)
        pkt += PACKET_END
        self._dump(bytes(pkt), False)
        self.ser.write(bytes(pkt))
        self.ser.flush()

    def pulse(self, character: bytes = b"\x7f") -> None:
        assert self.ser is not None
        while True:
            self.ser.write(character)
            self.ser.flush()
            time.sleep(0.030)
            if self.ser.in_waiting > 0:
                break

    def get_status_packet(self) -> bytes:
        status = self.read_packet()
        if status[0] != 0x00:
            raise StcProtocolError("incorrect magic in status packet")
        return status

    def connect(self) -> None:
        self.ser = serial.Serial(port=self.port, parity=serial.PARITY_NONE)
        self.ser.baudrate = self.baud_handshake
        self.ser.timeout = 0.5
        if hasattr(self.ser, "interCharTimeout"):
            self.ser.interCharTimeout = 0.5
        self.ser.reset_input_buffer()

        print("Waiting for MCU, please cycle power: ", end="")
        sys.stdout.flush()

        self.status_packet = None
        while not self.status_packet:
            try:
                self.pulse()
                sp = self.get_status_packet()
                if len(sp) < 23:
                    raise StcProtocolError("status packet too short")
                self.status_packet = sp
            except (StcFramingError, serial.SerialTimeoutException):
                pass
        print("done")

        self.ser.timeout = 15.0
        if hasattr(self.ser, "interCharTimeout"):
            self.ser.interCharTimeout = 1.0

        self._init_from_status()

    def _init_from_status(self) -> None:
        assert self.status_packet is not None
        sp = self.status_packet
        self.msr = sp[19]
        self.mcu_magic, = struct.unpack(">H", sp[20:22])
        self.cpu_6t = not bool(sp[19] & 1)
        cpu_t = 6.0 if self.cpu_6t else 12.0
        freq_counter = 0.0
        for i in range(8):
            freq_counter += struct.unpack(">H", sp[1 + 2 * i : 3 + 2 * i])[0]
        freq_counter /= 8.0
        self.mcu_clock_hz = (self.baud_handshake * freq_counter * cpu_t) / 7.0
        bl_version, bl_stepping = struct.unpack("BB", sp[17:19])
        self.mcu_bsl_version = "%d.%d%s" % (
            bl_version >> 4,
            bl_version & 0x0F,
            chr(bl_stepping),
        )

        if self.mcu_magic in MCU_BY_MAGIC:
            self.model_name, self.code_size, self.eeprom_size = MCU_BY_MAGIC[
                self.mcu_magic
            ]
        else:
            self.model_name = "UNKNOWN"
            self.code_size = 0
            self.eeprom_size = 0

        print("Target model:")
        print("  Name: %s" % self.model_name)
        print("  Magic: %04X" % self.mcu_magic)
        if self.code_size:
            print("  Code flash: %.1f KB" % (self.code_size / 1024.0))
            if self.eeprom_size:
                print("  EEPROM flash: %.1f KB" % (self.eeprom_size / 1024.0))
        print("Target frequency: %.3f MHz" % (self.mcu_clock_hz / 1e6))
        print("Target BSL version: %s" % self.mcu_bsl_version)
        self._print_options(self.msr)

    def _print_options(self, msr: int) -> None:
        print("Target options:")
        print("  cpu_6t_enabled=%s" % (not bool(msr & 1)))
        print("  bsl_pindetect_enabled=%s" % (not bool(msr & 4)))
        print("  eeprom_erase_enabled=%s" % (not bool(msr & 8)))
        print("  clock_gain=%s" % ("high" if msr & 16 else "low"))
        print("  ale_enabled=%s" % bool(msr & 32))
        print("  xram_enabled=%s" % bool(msr & 64))
        print("  watchdog_por_enabled=%s" % bool(msr & 128))

    def calculate_baud(self) -> tuple[int, int, int, int]:
        sample_rate = 16 if self.cpu_6t else 32
        brt = 65536 - round(
            self.mcu_clock_hz / (self.baud_transfer * sample_rate)
        )
        brt_csum = (2 * (256 - brt)) & 0xFF
        baud_actual = self.mcu_clock_hz / (
            sample_rate * (65536 - brt)
        )
        baud_error = abs(self.baud_transfer - baud_actual) * 100.0 / self.baud_transfer
        if baud_error > 5.0:
            print(
                "WARNING: baudrate error is %.2f%%. Try a slower -b."
                % baud_error,
                file=sys.stderr,
            )
        iap_wait = 0x80
        if self.mcu_clock_hz < 5e6:
            iap_wait = 0x83
        elif self.mcu_clock_hz < 10e6:
            iap_wait = 0x82
        elif self.mcu_clock_hz < 20e6:
            iap_wait = 0x81
        delay = 0xA0
        return brt, brt_csum, iap_wait, delay

    def handshake(self) -> None:
        assert self.ser is not None
        print("Switching to %d baud: " % self.baud_transfer, end="")
        sys.stdout.flush()
        brt, brt_csum, iap, delay = self.calculate_baud()

        print("checking ", end="")
        sys.stdout.flush()
        pkt = bytes([0x8F]) + struct.pack(">H", brt)
        pkt += bytes([0xFF - (brt >> 8), brt_csum, delay, iap])
        self.write_packet(pkt)
        time.sleep(0.1)
        self.ser.baudrate = self.baud_transfer
        response = self.read_packet()
        self.ser.baudrate = self.baud_handshake
        if response[0] != 0x8F:
            raise StcProtocolError("incorrect magic in handshake packet")

        print("setting ", end="")
        sys.stdout.flush()
        pkt = bytes([0x8E]) + struct.pack(">H", brt)
        pkt += bytes([0xFF - (brt >> 8), brt_csum, delay])
        self.write_packet(pkt)
        time.sleep(0.1)
        self.ser.baudrate = self.baud_transfer
        response = self.read_packet()
        if response[0] != 0x8E:
            raise StcProtocolError("incorrect magic in handshake packet")

        print("testing ", end="")
        sys.stdout.flush()
        pkt = bytes([0x80, 0x00, 0x00, 0x36, 0x01]) + struct.pack(
            ">H", self.mcu_magic
        )
        for _ in range(4):
            self.write_packet(pkt)
            response = self.read_packet()
            if response[0] != 0x80:
                raise StcProtocolError("incorrect magic in handshake packet")
        print("done")

    def erase_flash(self, erase_size: int) -> None:
        blks = ((erase_size + 511) // 512) * 2
        print("Erasing %d blocks: " % blks, end="")
        sys.stdout.flush()
        pkt = bytes([0x84, blks, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33])
        self.write_packet(pkt)
        response = self.read_packet()
        if response[0] != 0x80:
            raise StcProtocolError("incorrect magic in erase packet")
        print("done")

    def program_flash(self, data: bytes) -> None:
        n = len(data)
        print("Writing flash (%d bytes)..." % n)
        sys.stdout.flush()
        for i in range(0, n, PROGRAM_BLOCKSIZE):
            pkt = bytes(3)
            pkt += struct.pack(">H", i)
            pkt += struct.pack(">H", PROGRAM_BLOCKSIZE)
            pkt += data[i : i + PROGRAM_BLOCKSIZE]
            while len(pkt) < PROGRAM_BLOCKSIZE + 7:
                pkt += b"\x00"
            csum = sum(pkt[7:]) & 0xFF
            self.write_packet(pkt)
            response = self.read_packet()
            if len(response) < 1 or response[0] != 0x80:
                raise StcProtocolError("incorrect magic in write packet")
            if len(response) < 2 or response[1] != csum:
                raise StcProtocolError("verification checksum mismatch")
        print("Writing flash done.")

    def program_options(self) -> None:
        print("Setting options: ", end="")
        sys.stdout.flush()
        pkt = bytes([0x8D, self.msr & 0xFF, 0xFF, 0xFF, 0xFF])
        self.write_packet(pkt)
        response = self.read_packet()
        if response[0] != 0x8D:
            raise StcProtocolError("incorrect magic in option packet")
        print("done")

    def disconnect(self) -> None:
        if self.ser and self.ser.is_open:
            try:
                self.write_packet(bytes([0x82]))
            except (OSError, serial.SerialException):
                pass
            self.ser.close()
            print("Disconnected!")

    def _sizes(self, code_override: int | None) -> tuple[int, int]:
        if code_override is not None:
            return code_override, 0
        if not self.code_size:
            raise StcProtocolError(
                "未知 Magic %04X，请用 --code-size 指定代码区大小（字节）"
                % self.mcu_magic
            )
        return self.code_size, self.eeprom_size

    def run_erase(self, code_size_override: int | None) -> None:
        code, _ = self._sizes(code_size_override)
        self.handshake()
        self.erase_flash(code)
        self.disconnect()

    def run_program(self, image_path: str, code_size_override: int | None) -> None:
        code_size, ee_size = self._sizes(code_size_override)
        print("Loading flash: ", end="")
        sys.stdout.flush()
        bindata = load_code_image(image_path)

        if len(bindata) > code_size:
            print(
                "WARNING: code_image overflows into eeprom segment!",
                file=sys.stderr,
            )
        if len(bindata) > code_size + ee_size:
            print("WARNING: code_image truncated!", file=sys.stderr)
            bindata = bindata[: code_size + ee_size]

        if len(bindata) % 512:
            bindata += b"\xFF" * (512 - len(bindata) % 512)

        self.handshake()
        self.erase_flash(len(bindata))
        self.program_flash(bindata)
        self.program_options()
        self.disconnect()


def main() -> int:
    ap = argparse.ArgumentParser(description="STC89 ISP 精简工具（烧写 / 擦除）")
    ap.add_argument(
        "--version",
        action="version",
        version="stc89.py %s (version.txt in repo root)" % __version__,
    )
    ap.add_argument("-p", "--port", required=True, help="串口，如 COM3")
    ap.add_argument(
        "-b",
        "--baud",
        type=int,
        default=19200,
        help="握手与传输波特率",
    )
    ap.add_argument("-e", "--erase", action="store_true", help="仅擦除 Flash")
    ap.add_argument("-D", "--debug", action="store_true", help="打印收发帧")
    ap.add_argument(
        "--code-size",
        type=int,
        default=None,
        help="代码区字节数（未知型号时必填）",
    )
    ap.add_argument(
        "image",
        nargs="?",
        default=None,
        help="Intel HEX (.ihx/.hex) 或原始二进制",
    )
    args = ap.parse_args()

    if args.erase and args.image:
        ap.error("不能同时使用 -e 与镜像文件")
    isp = Stc89ISP(args.port, args.baud, args.baud, debug=args.debug)
    try:
        isp.connect()
        if args.image:
            isp.run_program(args.image, args.code_size)
        elif args.erase:
            isp.run_erase(args.code_size)
        else:
            isp.disconnect()
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr)
        isp.disconnect()
        return 2
    except (StcFramingError, StcProtocolError, ValueError) as ex:
        print("Error: %s" % ex, file=sys.stderr)
        isp.disconnect()
        return 1
    except serial.SerialException as ex:
        print("Serial error: %s" % ex, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
