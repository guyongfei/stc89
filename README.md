# stc89

本仓库提供两套 **STC89 系列** 工具：命令行可擦除、烧写；网页只做擦除和烧写（HEX 用外部编译器生成，例如 SDCC 的 `main.ihx`）。

**版本号**：根目录 **`version.txt`** 一行语义化版本（如 `0.1.0`）。`stc89.py` 与 `web-sdcc` 共用该文件；发布时只改此处即可。

- 命令行查看：`python stc89.py --version`
- 网页：标题与页眉会显示 `web-sdcc` 当前版本；终端启动 `python server.py` 时也会打印版本号。

| | **版本一：`stc89.py`** | **版本二：`web-sdcc/`** |
|---|------------------------|---------------------------|
| **形态** | 命令行脚本（Python + pyserial） | 本地 HTTP 服务 + 浏览器页面 |
| **串口** | 本机 COM 口，由参数 `-p` 指定 | 浏览器 **Web Serial** 选端口（Chrome / Edge） |
| **主要用途** | 读芯片信息、擦除、烧写 HEX/二进制、写选项字 | 浏览器里 **Web Serial 擦除 / 烧写**（协议与 `stc89.py` 一致） |
| **依赖** | Python 3.10+、`pyserial` | Python 3、Chromium 系浏览器（Web Serial） |

---

## 版本一：命令行 `stc89.py`（pyserial）

与 [stcgal](https://github.com/grigorig/stcgal) 中 `Stc89Protocol` 帧格式对齐，便于脚本化与二次开发。

### 依赖安装

```bash
pip install pyserial
```

（包名是 **pyserial**，勿装成 PyPI 上的 `serial`。）

### 如何启动

在**仓库根目录**（与 `stc89.py` 同级）打开终端，执行：

```bash
python stc89.py -p <串口> -b 19200 [选项] [镜像路径]
```

示例见下文。出现 `Waiting for MCU, please cycle power:` 后，对目标 **断电再上电** 进入 ISP。

### 能力摘要

- **仅连接**（不传镜像、不加 `-e`）：打印型号 / Magic / 代码区与 EEPROM（若已知）、主频、BSL、选项位后断开。
- **擦除**：`-e` → 握手 → 擦除 → 断开。
- **烧写**：传入 **`.ihx` / `.hex` / `.ihex` 或二进制`** → 握手 → 按镜像长度擦除 → **128 字节块写入** → **写选项（`0x8D`）** → 断开。

不包含：读回芯片、单独改选项、官方加密与全型号适配；复杂场景请用 **STC-ISP** 或 **stcgal**。

### 常用命令

```bash
# 仅读信息
python stc89.py -p COM3 -b 19200

# 仅擦除
python stc89.py -p COM3 -b 19200 -e

# 烧写 SDCC 生成的 HEX
python stc89.py -p COM3 -b 19200 main.ihx

# 调试：打印收发帧
python stc89.py -p COM3 -b 19200 -D main.ihx
```

未知 Magic 时需加 `--code-size <字节>`（擦除、烧写均可能用到）。

### 命令行参数

| 参数 | 说明 |
|------|------|
| `-p`, `--port` | 串口，如 `COM3` 或 `/dev/ttyUSB0` |
| `-b`, `--baud` | 握手与传输波特率，默认 `19200` |
| `-e`, `--erase` | 仅擦除；**不可**与镜像参数同时出现 |
| `-D`, `--debug` | 收发帧十六进制输出到 stderr |
| `--code-size` | 代码区字节数（未知型号时建议指定） |
| `image` | 可选：HEX 或二进制路径；有则执行烧写流程 |

### 型号映射

源码 `MCU_BY_MAGIC`：`Magic → (名称, 代码区字节, EEPROM 字节)`，与 stcgal STC89xRC 一致。镜像超过代码区或总容量时脚本会告警。

---

## 版本二：`web-sdcc/`（浏览器 Web Serial 烧写）

目录：`web-sdcc/`（`server.py` 只提供页面，`stc89-serial.js` 在浏览器里完成擦除和烧写）。

### 依赖

- **Python 3**：只用于跑本地 HTTP 服务。
- **浏览器**：Chrome / Edge 等。Web Serial 要求 **http(s)**，不能用 `file://` 打开页面。

### 如何启动

```bash
cd web-sdcc
python server.py
```

终端会打印地址（默认 **`http://127.0.0.1:8765/`**）。用浏览器打开该地址。

### 页面功能

- 选择本地 **`.ihx` / `.hex`** 后烧写，或只擦除。未知 Magic 时可填代码区字节数。
- 串口参数：波特率、数据位、校验、停止位、流控。浏览器不支持的项（5/6 数据位、标记/空格校验、1.5 停止位、软件流控）显示为灰色，不能选。
- STC89 ISP 请保持 **8 数据位、无校验、1 停止位、无流控**，波特率默认 19200。协议本身不能用来烧其它系列的板子。
- 调试日志、RX/TX 字节日志、等待 MCU 时可取消。

HEX 仍可用命令行烧写，例如：

```bash
python stc89.py -p COM3 -b 19200 main.ihx
```

---

## 硬件与操作（两版本共用）

- 接线：**RX / TX 交叉**、**GND 共地**；确认 USB 转串口对应 **COM 口**（CLI）或在 Web Serial 列表里选对设备（勿选蓝牙音频等非串口项）。
- **冷启动**：出现「等待 MCU / Waiting for MCU」后，尽快对目标 **断电再上电**，错过窗口会长时间等不到状态包。

---

## 常见问题

- **一直停在 “Waiting for MCU”**（CLI 或 Web）：上电时机、接线、波特率；Web 端还可点「取消等待」后重试。
- **`WARNING: baudrate error`**（CLI）：晶振与 `-b` 组合下误差偏大，可尝试更低波特率。
- **`WARNING: code_image overflows`**（CLI）：镜像大于当前型号代码区，请核对容量与 HEX。
- **串口打不开**（CLI）：COM 占用、权限；Linux 用户是否在 `dialout` 组。
- **Web Serial 无端口 / blocklist 提示**：用 Chromium；控制台里 blocklist 多为屏蔽耳机等，选 **USB 转串口** 设备。

---

## 免责声明

本仓库工具会 **擦除并可能改写** 单片机程序区（CLI 烧写还会 **写入选项字**）。使用前请确认型号、接线与镜像来源；损失由使用者自行承担。量产与复杂选项请优先 **STC-ISP** 或 **stcgal**。

## 许可

若使用或分发，请遵守你对 stcgal 等上游项目所适用的许可要求；本仓库仅为个人/学习用途的参考实现。
