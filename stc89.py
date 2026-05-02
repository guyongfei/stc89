import serial
import time


class STC89ISP:
    def __init__(self, port, baud=19600):
        self.ser = serial.Serial(port, baud, timeout=0.05)

    # =========================
    # 1. 进入 ISP（关键：循环 + 持续发送 0x7F）
    # =========================
    def enter_isp(self, timeout=3.0):
        print("Entering ISP...")

        buf = bytearray()

        while True:
            # 清空接收缓存（避免旧数据干扰）
            self.ser.reset_input_buffer()
            self.ser.write(b'\x7F')

            time.sleep(0.1)
            print("ISP response:", self.ser.in_waiting)

            data = self.ser.read(100)
            if data:
                print("ISP response:", data.hex())
                buf.extend(data)
                return bytes(buf)

    # =========================
    # 2. 构造 ISP 命令帧
    # =========================
    def build_frame(self, cmd, data=b''):
        frame = bytearray()

        frame.append(0x46)  # HDR
        frame.append(0xB9)

        frame.append(cmd)

        length = len(data)
        frame.append((length >> 8) & 0xFF)
        frame.append(length & 0xFF)

        frame.extend(data)

        # 校验（基础版本，不含 seed）
        chk = sum(frame[2:]) & 0xFF
        frame.append(chk)

        frame.append(0x16)  # END

        return frame

    # =========================
    # 3. 擦除 Flash
    # =========================
    def erase(self):
        print("Erasing flash...")

        # CMD = 0x84（STC89 系列擦除命令）
        frame = self.build_frame(0x84, b'')

        print("Erase CMD:", frame.hex())

        self.ser.write(frame)

        time.sleep(0.5)

        resp = self.ser.read(128)

        print("Erase response:", resp.hex())

        if resp:
            print("Erase command sent (check response manually)")
        else:
            print("No response (可能校验或时序问题)")

    # =========================
    # 4. 关闭串口
    # =========================
    def close(self):
        self.ser.close()


# =========================
# 主程序
# =========================
if __name__ == "__main__":
    isp = STC89ISP("COM3", 19600)

    resp = isp.enter_isp()

    if not resp:
        print("❌ Failed to enter ISP")
        isp.close()
        exit(1)

    print("✅ ISP OK")

    isp.erase()

    isp.close()