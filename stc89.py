#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
精简版 STC89 ISP（与 stcgal Stc89Protocol 帧格式/握手/擦除一致）。
依赖: pyserial
用法: python stc89.py -p COM3 -b 19200 -e [-D]
"""

from __future__ import annotations

import argparse
import struct
import sys
import time

import serial

# 帧常量（stcgal protocols.Stc89Protocol / StcBaseProtocol）
PACKET_START = b"\x46\xb9"
PACKET_END = b"\x16"
PACKET_MCU = b"\x68"
PACKET_HOST = b"\x6a"

# stcgal models.py：STC89xRC 系列 magic -> (显示名, 代码区字节数，擦除用)
MCU_BY_MAGIC: dict[int, tuple[str, int]] = {
    0xF001: ("STC89C51RC/LE51RC", 4096),
    0xF002: ("STC89C52RC/LE52RC", 8192),
    0xF004: ("STC89C53RC/LE53RC", 14336),
    0xF006: ("STC89C06RC/LE06RC", 6144),
    0xF007: ("STC89C07RC/LE07RC", 7168),
    0xF00A: ("STC89C10RC/LE10RC", 10240),
    0xF00C: ("STC89C12RC/LE12RC", 12288),
}


class StcFramingError(Exception):
    pass


class StcProtocolError(Exception):
    pass


def _hex(data: bytes) -> str:
    return " ".join(f"{b:02X}" for b in data)


class Stc89ISP:
    """stcgal Stc89Protocol 中与连接、握手、擦除、断开等价的最小子集。"""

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
        # 与 stcgal 一致：base 取 packet[5:-1]，Stc89 再去掉尾端一字节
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
            self.model_name, self.code_size = MCU_BY_MAGIC[self.mcu_magic]
        else:
            self.model_name = "UNKNOWN"
            self.code_size = 0

        print("Target model:")
        print("  Name: %s" % self.model_name)
        print("  Magic: %04X" % self.mcu_magic)
        if self.code_size:
            print("  Code flash: %.1f KB" % (self.code_size / 1024.0))
        print("Target frequency: %.3f MHz" % (self.mcu_clock_hz / 1e6))
        print("Target BSL version: %s" % self.mcu_bsl_version)
        self._print_options(sp[19])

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

    def disconnect(self) -> None:
        if self.ser and self.ser.is_open:
            try:
                self.write_packet(bytes([0x82]))
            except (OSError, serial.SerialException):
                pass
            self.ser.close()
            print("Disconnected!")

    def run_erase(self, code_size_override: int | None) -> None:
        code = code_size_override or self.code_size
        if not code:
            raise StcProtocolError(
                "未知 Magic %04X，请用 --code-size 指定代码区大小（字节）"
                % self.mcu_magic
            )
        self.handshake()
        self.erase_flash(code)
        self.disconnect()


def main() -> int:
    ap = argparse.ArgumentParser(description="STC89 ISP 精简工具（擦除）")
    ap.add_argument("-p", "--port", required=True, help="串口，如 COM3")
    ap.add_argument(
        "-b",
        "--baud",
        type=int,
        default=19200,
        help="握手与传输波特率（默认同 stcgal -b）",
    )
    ap.add_argument("-e", "--erase", action="store_true", help="擦除 Flash")
    ap.add_argument("-D", "--debug", action="store_true", help="打印收发帧")
    ap.add_argument(
        "--code-size",
        type=int,
        default=None,
        help="代码区字节数（未知型号时必填）",
    )
    args = ap.parse_args()

    isp = Stc89ISP(args.port, args.baud, args.baud, debug=args.debug)
    try:
        isp.connect()
        if args.erase:
            isp.run_erase(args.code_size)
        else:
            isp.disconnect()
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr)
        isp.disconnect()
        return 2
    except (StcFramingError, StcProtocolError) as ex:
        print("Protocol error: %s" % ex, file=sys.stderr)
        isp.disconnect()
        return 1
    except serial.SerialException as ex:
        print("Serial error: %s" % ex, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
