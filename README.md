# stc89

面向 **STC89 系列** 的精简串口 ISP 小工具：连接、握手、擦除、**写入 Flash**、**写芯片选项字** 的流程与 [stcgal](https://github.com/grigorig/stcgal) 中 `Stc89Protocol` 的帧格式与步骤对齐，便于在本机脚本化或二次开发。

当前能力（`stc89.py`）：

- **仅连接**：打印型号 / Magic / 代码区与 EEPROM 容量（若已知）、估算主频、BSL 版本、选项位摘要后断开。
- **擦除**：`-e` → 握手 → 按代码区大小擦除 → 断开。
- **烧写**：提供 **Intel HEX（`.ihx` / `.hex`）或原始二进制** 路径 → 加载镜像 → 握手 → 按镜像长度擦除 → **按 128 字节块写入** → **写选项（`0x8D`，沿用当前状态包中的 MSR）** → 断开。

不包含：读回芯片、单独改选项而不烧写、STC 官方加密与全部型号适配；复杂场景请用 **STC-ISP** 或 **stcgal**。

## 环境要求

- Python 3.10+（使用了 `|` 类型注解写法）
- [pyserial](https://github.com/pyserial/pyserial)（`pip install pyserial`；包名是 **pyserial**，不要装成 PyPI 上的 `serial`）

## 使用步骤

1. 接好 USB 转串口与目标板 **RX/TX/GND**，确认 **COM 口号**。
2. 运行命令后，终端出现 `Waiting for MCU, please cycle power:` 时，对目标板 **断电再上电**（或冷复位），使芯片进入 ISP 监控区。
3. 看到 `done` 及型号/频率等信息后：若带 **镜像路径** 则进入烧写；若带 **`-e`** 则仅擦除；若两者都没有则打印信息后断开。

### 仅连接并打印芯片信息（不擦除、不烧写）

```bash
python stc89.py -p COM3 -b 19200
```

### 仅擦除 Flash

```bash
python stc89.py -p COM3 -b 19200 -e
```

### 烧写 Intel HEX（如 SDCC 生成的 `main.ihx`）

```bash
python stc89.py -p COM3 -b 19200 main.ihx
```

也可使用 `.hex` / `.ihex`；若为**原始二进制**，直接传文件名（脚本按二进制读入）。

### 调试：打印收发数据帧

```bash
python stc89.py -p COM3 -b 19200 -D main.ihx
```

### 未知型号（Magic 不在内置表）

需用 `--code-size` 指定**代码区字节数**（擦除与烧写路径均可能需要）：

```bash
python stc89.py -p COM3 -b 19200 -e --code-size 8192
python stc89.py -p COM3 -b 19200 --code-size 8192 firmware.ihx
```

## 命令行参数

| 参数 | 说明 |
|------|------|
| `-p`, `--port` | 串口名，如 `COM3`（Windows）或 `/dev/ttyUSB0`（Linux） |
| `-b`, `--baud` | 握手与后续通信波特率，默认 `19200`（与常见 stcgal 用法一致） |
| `-e`, `--erase` | **仅擦除**；不能与镜像参数同时使用 |
| `-D`, `--debug` | 将收发帧以十六进制打到 stderr |
| `--code-size` | 代码区大小（字节），未知 Magic 时建议指定 |
| `image` | 可选位置参数：Intel HEX 或二进制镜像路径；提供则执行**擦除 + 烧写 + 写选项** |

## 已知型号映射

源码中 `MCU_BY_MAGIC` 与 stcgal `models` 中 STC89xRC 系列对齐：`Magic → (名称, 代码区字节, EEPROM 字节)`。例如 `STC89C52RC` 对应 8192 字节代码区、6144 字节 EEPROM 等。烧写时若镜像长度超过代码区会给出溢出告警；超过代码区+EEPROM 总和会截断并告警。

## web-sdcc（本地网页编译 + Web Serial）

`web-sdcc/` 提供 **浏览器里编辑 C 源码 → 本机 SDCC 编译 → 得到 Intel HEX（`.ihx`）**，以及 **Web Serial 擦除**（与 `stc89.py -e` 协议一致）。须用 **Chrome / Edge** 等同源 `http://127.0.0.1:8765/` 打开，勿用 `file://`。

### 环境

- Python 3（运行 `server.py`）
- 已安装 [SDCC](https://sdcc.sourceforge.net/)，且 `sdcc` 在 **PATH** 中可用

### 使用

```bash
cd web-sdcc
python server.py
```

### 功能摘要

| 项目 | 说明 |
|------|------|
| 编译 | `sdcc -mmcs51 --model-small --out-fmt-ihx`；默认示例使用 `#include <8052.h>`，延时循环变量建议 `volatile` 以免被优化 |
| 产物 | 页面展示 HEX 文本，可下载 `main.ihx`；可用根目录 `stc89.py` 烧写该文件 |
| API | `POST /api/compile`，JSON `{"source":"..."}` |
| Web Serial | 可选擦除、波特率、未知 Magic 时的代码区字节数、帧调试与 **RX/TX 字节日志** |

### HTTP API

- `POST /api/compile`：`Content-Type: application/json`，`{"source": "..."}`  
- 成功：`200`，`{"ok": true, "hex": "...", "stderr": "..."}`  
- 失败：`200`，`{"ok": false, "stderr": "..."}`；非法 JSON 等为 `400`

## 常见问题

- **一直停在 “Waiting for MCU”**：多数是上电窗口错过。应先运行命令，再在提示出现后 **立刻** 给目标上电；或检查 RX/TX 是否交叉接对、共地是否可靠。
- **`WARNING: baudrate error`**：当前晶振与所选 `-b` 组合下估算误差偏大，可换用更低的 `-b`（如 `9600`）再试。
- **`WARNING: code_image overflows`**：镜像比当前型号**代码区**还大，可能写入 EEPROM 区；请确认 HEX 与芯片容量是否匹配。
- **串口打不开**：检查 COM 号、是否被其他软件占用；Linux 注意用户是否在 `dialout` 组。

## 免责声明

本工具会 **擦除并改写** 单片机程序区（烧写路径还会 **写入选项字**）。使用前请确认型号、接线与镜像来源；因误操作或硬件差异导致的损失由使用者自行承担。量产、加密芯片、选项字精细配置等请优先使用官方 STC-ISP 或成熟的 stcgal。

## 许可

若使用或分发，请遵守你对 stcgal 等上游项目所适用的许可要求；本仓库脚本仅为个人/学习用途的参考实现。
