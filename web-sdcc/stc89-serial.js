/**
 * STC89 ISP 子集（与 stc89.py / stcgal Stc89Protocol 帧格式一致）：连接、握手、擦除。
 * 依赖 Web Serial API（Chromium 系，且须 localhost 或 HTTPS）。
 */

const PACKET_START = new Uint8Array([0x46, 0xb9]);
const PACKET_END = 0x16;
const PACKET_MCU = 0x68;
const PACKET_HOST = 0x6a;

const MCU_BY_MAGIC = new Map([
  [0xf001, { name: "STC89C51RC/LE51RC", codeSize: 4096 }],
  [0xf002, { name: "STC89C52RC/LE52RC", codeSize: 8192 }],
  [0xf004, { name: "STC89C53RC/LE53RC", codeSize: 14336 }],
  [0xf006, { name: "STC89C06RC/LE06RC", codeSize: 6144 }],
  [0xf007, { name: "STC89C07RC/LE07RC", codeSize: 7168 }],
  [0xf00a, { name: "STC89C10RC/LE10RC", codeSize: 10240 }],
  [0xf00c, { name: "STC89C12RC/LE12RC", codeSize: 12288 }],
]);

function u8concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class StcFramingError extends Error {}
class StcProtocolError extends Error {}

/** 用户在「等待 MCU」阶段点击取消 */
export class ConnectAbortedError extends Error {
  constructor() {
    super("已取消等待 MCU");
    this.name = "ConnectAbortedError";
  }
}

/** 后台读入并合并为可读队列，避免 Promise.race 与 reader.read 丢字节 */
class RxQueue {
  /**
   * @param {ReadableStreamDefaultReader<Uint8Array>} reader
   * @param {(chunk: Uint8Array) => void} [onRxChunk] 从串口底层读到的块（用于字节日志）
   */
  constructor(reader, onRxChunk) {
    this.reader = reader;
    this.buf = new Uint8Array(0);
    this._err = null;
    this._onRxChunk = typeof onRxChunk === "function" ? onRxChunk : null;
    this._pump();
  }

  async _pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value && value.length) {
          if (this._onRxChunk) {
            try {
              this._onRxChunk(value instanceof Uint8Array ? value : new Uint8Array(value));
            } catch (_) {}
          }
          this.buf = u8concat(this.buf, value);
        }
      }
    } catch (e) {
      this._err = e;
    }
  }

  /**
   * 整段总超时（用于短读、与旧逻辑一致）。
   */
  async readN(n, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (this.buf.length < n) {
      if (this._err) throw this._err;
      if (Date.now() > deadline) throw new Error("read timeout");
      await sleep(10);
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  /**
   * 近似 pyserial「字节间超时」：首字节可等满 maxTotalMs；一旦有数据，若 idleMs 内长度不再增长则超时。
   * 解决 CH340 + Web Serial 下整帧 55 字节已收 54、最后一字节稍晚到却被 readN(55,4000) 整段死线误杀的问题。
   */
  async readNIdle(n, idleMs, maxTotalMs) {
    const t0 = Date.now();
    let lastGrowAt = null;
    let prevLen = this.buf.length;
    while (this.buf.length < n) {
      if (this._err) throw this._err;
      const now = Date.now();
      if (now - t0 > maxTotalMs) throw new Error("read timeout");
      await sleep(4);
      const L = this.buf.length;
      if (L > prevLen) {
        prevLen = L;
        lastGrowAt = Date.now();
      } else if (lastGrowAt != null && L < n && Date.now() - lastGrowAt > idleMs) {
        throw new Error("read timeout");
      }
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  /** 把已读出的字节塞回队首（用于 pulse 探测） */
  unshift(chunk) {
    if (!chunk || !chunk.length) return;
    this.buf = u8concat(chunk, this.buf);
  }

  /** 丢弃未消费字节（读帧超时/组帧失败后必须调用，否则会错位读到 00/01/65 等「假首字节」） */
  clear() {
    const n = this.buf.length;
    this.buf = new Uint8Array(0);
    return n;
  }
}

function hexU8(u8) {
  return Array.from(u8, (b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

function extractPayloadStc89(packet) {
  if (packet[packet.length - 1] !== PACKET_END) {
    throw new StcFramingError("incorrect frame end");
  }
  const csumRx = packet[packet.length - 2];
  let sum = 0;
  for (let i = 2; i < packet.length - 2; i++) sum += packet[i];
  if ((sum & 0xff) !== csumRx) {
    throw new StcFramingError("packet checksum mismatch");
  }
  const body = packet.subarray(5, packet.length - 1);
  return body.subarray(0, body.length - 1);
}

function packU16BE(v) {
  return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
}

function readU16BE(u8, off) {
  return (u8[off] << 8) | u8[off + 1];
}

const LOG_PREFIX = "[stc89-serial]";

export class Stc89WebSerial {
  constructor(options) {
    this.baudHandshake = options.baudHandshake;
    this.baudTransfer = options.baudTransfer;
    this.debug = !!options.debug;
    /** 为 true 时记录每条 TX 及串口底层 RX 块（十六进制），与「帧级调试」独立 */
    this.byteLog = !!options.byteLog;
    this.log = options.log || (() => {});
    this.port = null;
    this.writer = null;
    this.rx = null;
    this._reader = null;
    this.currentBaud = null;
    this.statusPacket = null;
    this.mcuMagic = 0;
    this.mcuClockHz = 0;
    this.mcuBslVersion = "";
    this.modelName = "";
    this.codeSize = 0;
    this.cpu6t = false;
    /** 由 requestAbortConnect() 置位，connect/pulse 轮询后抛出 ConnectAbortedError */
    this._abortConnect = false;
  }

  /** 在等待 MCU 同步时调用，可结束死循环并触发断开 */
  requestAbortConnect() {
    this._abortConnect = true;
    this._trace("requestAbortConnect: 已请求取消等待");
  }

  /** 页面日志 + 浏览器控制台（便于复制整段发给别人排查） */
  _trace(msg) {
    const ts = new Date().toISOString();
    const line = `${ts} ${msg}`;
    this.log(line);
    if (typeof console !== "undefined" && console.log) {
      console.log(LOG_PREFIX, line);
    }
  }

  _dump(data, receive) {
    if (!this.debug) return;
    const tag = receive ? "<-" : "->";
    this.log(`${tag} ${hexU8(data)}`);
  }

  /** 字节日志：按底层 write / read 块各一行（避免逐字节刷屏） */
  _byteLine(dir, chunk) {
    if (!this.byteLog || !chunk || !chunk.length) return;
    const s = hexU8(chunk);
    this._trace(`${dir} +${chunk.length}: ${s}`);
  }

  async _txWrite(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    this._byteLine("TX", u8);
    await this.writer.write(u8);
  }

  async _attachStreams() {
    if (this._reader) {
      try {
        await this._reader.cancel();
      } catch (_) {}
      try {
        this._reader.releaseLock();
      } catch (_) {}
    }
    if (this.writer) {
      try {
        await this.writer.close();
      } catch (_) {}
      try {
        this.writer.releaseLock();
      } catch (_) {}
    }
    this._reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    const onRx = this.byteLog ? (c) => this._byteLine("RX", c) : null;
    this.rx = new RxQueue(this._reader, onRx);
    this.currentBaud = this.port.baudRate ?? this.currentBaud;
  }

  async open(port) {
    this._abortConnect = false;
    this.port = port;
    let portHint = "(getInfo 不可用)";
    try {
      const info = port.getInfo && port.getInfo();
      if (info && (info.usbVendorId != null || info.usbProductId != null)) {
        portHint = `usbVendorId=0x${(info.usbVendorId ?? 0).toString(16)} usbProductId=0x${(info.usbProductId ?? 0).toString(16)}`;
      }
    } catch (_) {}
    this._trace(`open: 正在打开串口 ${portHint} baudHandshake=${this.baudHandshake} baudTransfer=${this.baudTransfer}`);
    await port.open({
      baudRate: this.baudHandshake,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      flowControl: "none",
    });
    this.currentBaud = this.baudHandshake;
    await this._attachStreams();
    this._trace(
      `open: 已打开 readable/writable 泵已启动；实际 baudRate=${port.baudRate ?? "?"}` +
        "（若 COM 对但无数据，优先查 RX/TX 是否交叉、GND、以及冷启动时机）",
    );
  }

  async _setBaud(baud) {
    if (!this.port) throw new Error("port not open");
    if (this.currentBaud === baud) {
      this._trace(`_setBaud: 已是 ${baud}，跳过重开`);
      return;
    }
    this._trace(`_setBaud: 关闭并重开为 ${baud} baud`);
    await this.port.close();
    await this.port.open({
      baudRate: baud,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      flowControl: "none",
    });
    this.currentBaud = baud;
    await this._attachStreams();
    this._trace(`_setBaud: 完成，当前 baudRate=${this.port.baudRate ?? "?"}`);
  }

  async writePacket(packetData) {
    const lenField = packetData.length + 5;
    const pkt = new Uint8Array(3 + 2 + packetData.length + 2);
    let i = 0;
    pkt[i++] = PACKET_START[0];
    pkt[i++] = PACKET_START[1];
    pkt[i++] = PACKET_HOST;
    pkt[i++] = (lenField >> 8) & 0xff;
    pkt[i++] = lenField & 0xff;
    pkt.set(packetData, i);
    i += packetData.length;
    let sum = 0;
    for (let j = 2; j < i; j++) sum += pkt[j];
    pkt[i++] = sum & 0xff;
    pkt[i++] = PACKET_END;
    this._dump(pkt, false);
    await this._txWrite(pkt);
  }

  async readPacket(timeoutMs) {
    try {
      let packet = await this.rx.readN(1, timeoutMs);
      if (packet[0] === PACKET_MCU) {
        this._trace(`readPacket: 首字节为 0x${packet[0].toString(16).toUpperCase()}（MCU 先发 68，按协议补全 46 B9 68）`);
        packet = u8concat(PACKET_START, new Uint8Array([PACKET_MCU]));
      } else {
        if (packet[0] !== PACKET_START[0]) {
          this._trace(`readPacket: 首字节 0x${packet[0].toString(16).toUpperCase()} 非 46 或 68，丢弃并重试`);
          this._dump(packet, true);
          throw new StcFramingError("incorrect frame start");
        }
        packet = u8concat(packet, await this.rx.readN(1, timeoutMs));
        if (packet[1] !== PACKET_START[1]) {
          this._trace(`readPacket: 帧头第二字节 0x${packet[1].toString(16).toUpperCase()} 非 B9`);
          this._dump(packet, true);
          throw new StcFramingError("incorrect frame start");
        }
        packet = u8concat(packet, await this.rx.readN(1, timeoutMs));
        if (packet[2] !== PACKET_MCU) {
          this._trace(`readPacket: 方向字节 0x${packet[2].toString(16).toUpperCase()} 非 68`);
          this._dump(packet, true);
          throw new StcFramingError("incorrect packet direction magic");
        }
      }
      packet = u8concat(packet, await this.rx.readN(2, timeoutMs));
      const packetLen = readU16BE(packet, 3);
      const rest = packetLen - 3;
      this._trace(`readPacket: 长度字段 packetLen=${packetLen}（剩余需读 ${rest} 字节；大块用字节间空闲超时）`);
      const idleMs = Math.min(2000, Math.max(600, timeoutMs));
      const maxBulkMs = Math.max(20000, timeoutMs * 4);
      packet = u8concat(packet, await this.rx.readNIdle(rest, idleMs, maxBulkMs));
      const payload = extractPayloadStc89(packet);
      this._dump(packet, true);
      return payload;
    } catch (e) {
      if (this.rx) {
        const left = this.rx.buf.length;
        this.rx.clear();
        this._trace(
          `readPacket: 失败并已清空 RX 队列（清前残留 ${left} 字节，避免下一轮从半帧中间读）: ${e.name || "Error"}: ${e.message || String(e)}`,
        );
      }
      throw e;
    }
  }

  async pulse() {
    let n7f = 0;
    const logEvery = 120;
    for (;;) {
      if (this._abortConnect) throw new ConnectAbortedError();
      await this._txWrite(new Uint8Array([0x7f]));
      n7f++;
      if (n7f % logEvery === 0) {
        this._trace(
          `pulse: 已发 ${n7f} 次 0x7F，仍未在 RX 上看到首字节（请确认已断电再上电、TX/RX 交叉、共地；握手波特与 stc89.py 默认一致为 19200）`,
        );
      }
      await sleep(30);
      try {
        const peek = await this.rx.readN(1, 200);
        this._trace(`pulse: 收到首字节 0x${peek[0].toString(16).toUpperCase().padStart(2, "0")}（已推回缓冲区，接着读完整帧）`);
        this.rx.unshift(peek);
        break;
      } catch (_) {
        /* 继续发 0x7F */
      }
    }
  }

  getStatusPacket(timeoutMs) {
    return this.readPacket(timeoutMs).then((status) => {
      if (status[0] !== 0x00) {
        const head = status.length ? hexU8(status.subarray(0, Math.min(8, status.length))) : "";
        this._trace(`getStatusPacket: 负载首字节应为 00，实际 0x${status[0].toString(16).toUpperCase()} 前若干字节: ${head}`);
        throw new StcProtocolError("incorrect magic in status packet");
      }
      this._trace(`getStatusPacket: 收到合法状态包，长度 ${status.length}`);
      return status;
    });
  }

  async connect() {
    /** 读满一帧状态包的总时限。500ms 在 Web Serial + CH340 上易中途超时，残留字节会导致后续 0x00/0x01/0x65 错位；与 pyserial 单字节超时语义不同，这里用整帧宽松上限。 */
    const connectTimeout = 4000;
    const afterTimeout = 15000;
    this.statusPacket = null;
    this._trace("connect: 进入等待 MCU 循环（与 stc89.py 相同：发 0x7F 直至收到状态帧）");
    this.log("等待 MCU，请给目标板上电或断电再上电…");
    let attempt = 0;
    while (!this.statusPacket) {
      if (this._abortConnect) throw new ConnectAbortedError();
      attempt++;
      this._trace(`connect: 第 ${attempt} 轮 — pulse() 然后 readPacket(${connectTimeout}ms) 读状态`);
      try {
        await this.pulse();
        const sp = await this.getStatusPacket(connectTimeout);
        if (sp.length < 23) {
          this._trace(`connect: 状态包过短 len=${sp.length}，重试`);
          throw new StcProtocolError("status packet too short");
        }
        this.statusPacket = sp;
      } catch (e) {
        if (e instanceof ConnectAbortedError) throw e;
        if (e instanceof StcFramingError) {
          this._trace(`connect: StcFramingError: ${e.message}，重试`);
          continue;
        }
        if (e.message === "read timeout") {
          this._trace(
            `connect: read timeout（${connectTimeout}ms 内未收齐整帧；已清空 RX。若仍反复超时请查接线/冷启动窗口；波特率保持 19200 与 stc89.py 一致即可）`,
          );
          continue;
        }
        if (e instanceof StcProtocolError) {
          this._trace(`connect: StcProtocolError: ${e.message}，重试`);
          continue;
        }
        this._trace(`connect: 未预期异常 ${e && e.name}: ${e && e.message}，向上抛出`);
        throw e;
      }
    }
    this.log("已收到状态包。");
    this._initFromStatus();
    this._defaultReadTimeout = afterTimeout;
  }

  _initFromStatus() {
    const sp = this.statusPacket;
    this.mcuMagic = readU16BE(sp, 20);
    this.cpu6t = !(sp[19] & 1);
    const cpuT = this.cpu6t ? 6.0 : 12.0;
    let freqCounter = 0;
    for (let i = 0; i < 8; i++) {
      freqCounter += readU16BE(sp, 1 + 2 * i);
    }
    freqCounter /= 8.0;
    this.mcuClockHz = (this.baudHandshake * freqCounter * cpuT) / 7.0;
    const blVersion = sp[17];
    const blStepping = sp[18];
    this.mcuBslVersion = `${blVersion >> 4}.${blVersion & 0x0f}${String.fromCharCode(blStepping)}`;
    const known = MCU_BY_MAGIC.get(this.mcuMagic);
    if (known) {
      this.modelName = known.name;
      this.codeSize = known.codeSize;
    } else {
      this.modelName = "UNKNOWN";
      this.codeSize = 0;
    }
    this.log(
      `型号: ${this.modelName}  Magic: 0x${this.mcuMagic.toString(16).toUpperCase().padStart(4, "0")}` +
        (this.codeSize ? `  Flash: ${(this.codeSize / 1024).toFixed(1)} KB` : "") +
        `  估算主频: ${(this.mcuClockHz / 1e6).toFixed(3)} MHz  BSL: ${this.mcuBslVersion}`,
    );
    const baudErr = this._baudErrorHint();
    if (baudErr) this.log(baudErr);
  }

  _baudErrorHint() {
    const sampleRate = this.cpu6t ? 16 : 32;
    const brt = 65536 - Math.round(this.mcuClockHz / (this.baudTransfer * sampleRate));
    const baudActual = this.mcuClockHz / (sampleRate * (65536 - brt));
    const err = (Math.abs(this.baudTransfer - baudActual) * 100.0) / this.baudTransfer;
    if (err > 5.0) {
      return `警告: 估算波特率误差约 ${err.toFixed(2)}%（握手仍为 19200，与 stc89.py 一致；若命令行工具正常可忽略本提示）`;
    }
    return "";
  }

  calculateBaud() {
    const sampleRate = this.cpu6t ? 16 : 32;
    const brt = 65536 - Math.round(this.mcuClockHz / (this.baudTransfer * sampleRate));
    const brtCsum = (2 * (256 - brt)) & 0xff;
    let iapWait = 0x80;
    if (this.mcuClockHz < 5e6) iapWait = 0x83;
    else if (this.mcuClockHz < 10e6) iapWait = 0x82;
    else if (this.mcuClockHz < 20e6) iapWait = 0x81;
    const delay = 0xa0;
    return { brt, brtCsum, iapWait, delay };
  }

  async handshake() {
    const tmo = this._defaultReadTimeout ?? 15000;
    const { brt, brtCsum, iapWait, delay } = this.calculateBaud();
    this._trace(`handshake: 开始 brt=${brt} brtCsum=0x${brtCsum.toString(16)} iapWait=0x${iapWait.toString(16)} delay=0x${delay.toString(16)} tmo=${tmo}ms`);
    this.log("握手: checking…");
    let pkt = new Uint8Array([0x8f, ...packU16BE(brt), (0xff - (brt >> 8)) & 0xff, brtCsum, delay, iapWait]);
    await this.writePacket(pkt);
    await sleep(100);
    await this._setBaud(this.baudTransfer);
    let response = await this.readPacket(tmo);
    await this._setBaud(this.baudHandshake);
    if (response[0] !== 0x8f) {
      this._trace(`handshake: 期望 8F 应答首字节，实际 0x${response[0].toString(16)}`);
      throw new StcProtocolError("incorrect magic in handshake packet (8F)");
    }
    this._trace("handshake: 8F 阶段 OK");

    this.log("握手: setting…");
    pkt = new Uint8Array([0x8e, ...packU16BE(brt), (0xff - (brt >> 8)) & 0xff, brtCsum, delay]);
    await this.writePacket(pkt);
    await sleep(100);
    await this._setBaud(this.baudTransfer);
    response = await this.readPacket(tmo);
    await this._setBaud(this.baudHandshake);
    if (response[0] !== 0x8e) {
      this._trace(`handshake: 期望 8E 应答首字节，实际 0x${response[0].toString(16)}`);
      throw new StcProtocolError("incorrect magic in handshake packet (8E)");
    }
    this._trace("handshake: 8E 阶段 OK");

    this.log("握手: testing…");
    pkt = new Uint8Array([0x80, 0x00, 0x00, 0x36, 0x01, ...packU16BE(this.mcuMagic)]);
    for (let i = 0; i < 4; i++) {
      await this.writePacket(pkt);
      response = await this.readPacket(tmo);
      if (response[0] !== 0x80) {
        throw new StcProtocolError("incorrect magic in handshake packet (80)");
      }
    }
    this.log("握手完成。");
    this._trace("handshake: 全部完成");
  }

  async eraseFlash(eraseSize) {
    const tmo = this._defaultReadTimeout ?? 15000;
    const blks = Math.floor((eraseSize + 511) / 512) * 2;
    this._trace(`eraseFlash: eraseSize=${eraseSize} blks=${blks}`);
    this.log(`擦除 ${blks} 个块…`);
    const pkt = new Uint8Array([0x84, blks & 0xff, 0x33, 0x33, 0x33, 0x33, 0x33, 0x33]);
    await this.writePacket(pkt);
    const response = await this.readPacket(tmo);
    if (response[0] !== 0x80) {
      this._trace(`eraseFlash: 期望应答首字节 80，实际 0x${response[0].toString(16)}`);
      throw new StcProtocolError("incorrect magic in erase packet");
    }
    this.log("擦除完成。");
  }

  async disconnect() {
    if (!this.port) return;
    try {
      if (this.writer) await this.writePacket(new Uint8Array([0x82]));
    } catch (_) {}
    try {
      if (this._reader) await this._reader.cancel();
    } catch (_) {}
    try {
      if (this._reader) this._reader.releaseLock();
    } catch (_) {}
    this._reader = null;
    this.rx = null;
    try {
      if (this.writer) await this.writer.close();
    } catch (_) {}
    try {
      if (this.writer) this.writer.releaseLock();
    } catch (_) {}
    this.writer = null;
    try {
      await this.port.close();
    } catch (_) {}
    this.port = null;
    this._trace("disconnect: 串口已关闭");
    this.log("已断开串口。");
  }

  async runErase(codeSizeOverride) {
    const code = codeSizeOverride || this.codeSize;
    if (!code) {
      throw new StcProtocolError(
        `未知 Magic 0x${this.mcuMagic.toString(16).toUpperCase().padStart(4, "0")}，请在页面填写「代码区字节数」后再擦除。`,
      );
    }
    try {
      await this.handshake();
      await this.eraseFlash(code);
    } finally {
      try {
        await this.disconnect();
      } catch (_) {}
    }
  }
}

export function webSerialSupported() {
  return typeof navigator !== "undefined" && !!navigator.serial;
}
