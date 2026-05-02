# stc89

面向 **STC89 系列** 的精简串口 ISP 小工具：握手、波特率协商、擦除 Flash 的流程与 [stcgal](https://github.com/grigorig/stcgal) 中 `Stc89Protocol` 的帧格式与步骤对齐，便于在本机脚本化或二次开发。

当前能力：**连接（发 `0x7F` 同步）→ 读状态包 → `0x8F` / `0x8E` / `0x80` 握手 → 擦除**；不包含写入 HEX、读芯片等完整烧录功能。

## 环境要求

- Python 3.10+（使用了 `|` 类型注解写法）
- [pyserial](https://github.com/pyserial/pyserial)（`pip install pyserial`；包名是 **pyserial**，不要装成 PyPI 上的 `serial`）

## 使用步骤

1. 接好 USB 转串口与目标板 **RX/TX/GND**，确认 **COM 口号**。
2. 运行命令后，终端出现 `Waiting for MCU, please cycle power:` 时，对目标板 **断电再上电**（或冷复位），使芯片进入 ISP 监控区。
3. 看到 `done` 及型号/频率等信息后，若带了 `-e` 会继续擦除。

### 仅连接并打印芯片信息（不擦除）

```bash
python stc89.py -p COM3 -b 19200
```

### 擦除 Flash

```bash
python stc89.py -p COM3 -b 19200 -e
```

### 调试：打印收发数据帧

```bash
python stc89.py -p COM3 -b 19200 -e -D
```

### 未知型号（Magic 不在内置表）

脚本会根据状态包解析型号与代码区大小；若 Magic 未识别，需手动指定代码区字节数后再擦除：

```bash
python stc89.py -p COM3 -b 19200 -e --code-size 8192
```

## 命令行参数

| 参数 | 说明 |
|------|------|
| `-p`, `--port` | 串口名，如 `COM3`（Windows）或 `/dev/ttyUSB0`（Linux） |
| `-b`, `--baud` | 握手与后续通信波特率，默认 `19200`（与常见 stcgal 用法一致） |
| `-e`, `--erase` | 执行擦除 |
| `-D`, `--debug` | 将收发帧以十六进制打到 stderr |
| `--code-size` | 代码区大小（字节），未知型号擦除时必填 |

## 已知型号映射

内置与 stcgal `models` 中 STC89xRC 系列一致的 Magic → 容量，例如 `STC89C52RC` 对应 8192 字节等，见源码中 `MCU_BY_MAGIC`。

## web-sdcc（本地网页编译）

`web-sdcc/` 提供 **浏览器里编辑 C 源码 → 本机 SDCC 编译 → 得到 Intel HEX（`.ihx`）** 的小工具，与根目录串口脚本独立，用于快速验证 SDCC 能否编过某段 8051 代码。

### 环境

- Python 3（运行 `server.py`）
- 已安装 [SDCC](https://sdcc.sourceforge.net/)，且 `sdcc` 在 **PATH** 中可用

### 使用

```bash
cd web-sdcc
python server.py
```

浏览器打开终端提示的地址（默认 `http://127.0.0.1:8765/`）。**须通过该 HTTP 服务访问页面**，不要用 `file://` 打开 `index.html`，否则 `fetch` 无法调用接口。

### 功能说明

| 项目 | 说明 |
|------|------|
| 目标 | MCS-51（8051），`sdcc -mmcs51 --model-small --out-fmt-ihx` |
| 页面 | 多行编辑源码、默认带一段最小可链接示例；**编译** 按钮提交当前源码 |
| 成功时 | 展示编译器标准输出/错误摘要（`stderr` 字段）、下方显示 **Intel HEX** 文本；可 **下载 `main.ihx`** |
| 失败时 | 红色区域展示错误信息（含 SDCC 输出） |
| 超时 | 单次编译最长约 60 秒 |
| STC89 擦除 | 页面底部 **Web Serial**（Chrome / Edge 等）：协议与根目录 `stc89.py -e` 一致；可选填代码区字节数（未知 Magic 时）；调试选项可打印收发帧十六进制 |

### HTTP API（供脚本或前端调用）

- `POST /api/compile`
- 请求体：`Content-Type: application/json`，形如 `{"source": "// C 源码字符串"}`  
- 成功：`200`，`{"ok": true, "hex": "<ihx 全文>", "stderr": "..."}`  
- 失败：`200`，`{"ok": false, "stderr": "..."}`；JSON 非法等为 `400`

## 常见问题

- **一直停在 “Waiting for MCU”**：多数是上电窗口错过。应先运行命令，再在提示出现后 **立刻** 给目标上电；或检查 RX/TX 是否交叉接对、共地是否可靠。
- **`WARNING: baudrate error`**：当前晶振与所选 `-b` 组合下误差偏大，可换用更低的 `-b`（如 `9600`）再试。
- **串口打不开**：检查 COM 号、是否被其他软件占用；Linux 注意用户是否在 `dialout` 组。

## 免责声明

本工具会 **擦除单片机程序区**。使用前请确认型号与接线；因误操作或硬件差异导致的损失由使用者自行承担。完整烧录、选项字修改等请优先使用官方 STC-ISP 或成熟的 stcgal。

## 许可

若使用或分发，请遵守你对 stcgal 等上游项目所适用的许可要求；本仓库脚本仅为个人/学习用途的参考实现。
