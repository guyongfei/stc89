/**
 * STC89 ISP 子集（与 stc89.py / stcgal Stc89Protocol 帧格式一致）：连接、握手、擦除、烧写。
 * 依赖 Web Serial API（Chromium 系，且须 localhost 或 HTTPS）。
 */

const PROGRAM_BLOCKSIZE = 128;

const PACKET_START = new Uint8Array([0x46, 0xb9]);
const PACKET_END = 0x16;
const PACKET_MCU = 0x68;
const PACKET_HOST = 0x6a;

const MCU_BY_MAGIC = new Map([
  [0xf001, { name: "STC89C51RC/LE51RC", codeSize: 4096, eepromSize: 10240 }],
  [0xf002, { name: "STC89C52RC/LE52RC", codeSize: 8192, eepromSize: 6144 }],
  [0xf004, { name: "STC89C53RC/LE53RC", codeSize: 14336, eepromSize: 0 }],
  [0xf006, { name: "STC89C06RC/LE06RC", codeSize: 6144, eepromSize: 8192 }],
  [0xf007, { name: "STC89C07RC/LE07RC", codeSize: 7168, eepromSize: 7168 }],
  [0xf00a, { name: "STC89C10RC/LE10RC", codeSize: 10240, eepromSize: 4096 }],
  [0xf00c, { name: "STC89C12RC/LE12RC", codeSize: 12288, eepromSize: 2048 }],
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

/** Intel HEX 行体校验（与 stcgal ihex 一致） */
function _ihexLineChecksum(body) {
  let s = 0;
  for (let i = 0; i < body.length; i++) s += body[i];
  return (-s) & 0xff;
}

/** @param {Map<number, Uint8Array>} areas */
function _ihexInsert(areas, istart, idata) {
  const iend = istart + idata.length;
  let areaStart = null;
  for (const [start, blob] of areas.entries()) {
    const end = start + blob.length;
    if (istart >= start && istart <= end) {
      areaStart = start;
      break;
    }
  }
  if (areaStart == null) {
    areas.set(istart, Uint8Array.from(idata));
    return;
  }
  const blob = areas.get(areaStart);
  const head = blob.subarray(0, istart - areaStart);
  const tail = blob.subarray(iend - areaStart);
  const out = new Uint8Array(head.length + idata.length + tail.length);
  out.set(head, 0);
  out.set(idata, head.length);
  out.set(tail, head.length + idata.length);
  areas.set(areaStart, out);
}

/** @param {Map<number, Uint8Array>} areas */
function _ihexExtract(areas, start = 0) {
  let maxEnd = start;
  for (const [addr, data] of areas.entries()) {
    if (addr >= start) maxEnd = Math.max(maxEnd, addr + data.length);
  }
  const result = new Uint8Array(Math.max(0, maxEnd - start));
  for (const [addr, data] of areas.entries()) {
    if (addr < start) continue;
    const off = addr - start;
    result.set(data, off);
  }
  return result;
}

function _hexDecodeAscii(hexAscii) {
  const clean = hexAscii.replace(/\s/g, "");
  if (clean.length % 2 !== 0) throw new Error("Invalid hex length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * 解析 Intel HEX 文本为连续二进制（与 stcgal ihex 对 00/01/02/03/04/05 的处理一致）。
 * @param {string} text
 * @returns {Uint8Array}
 */
export function parseIntelHex(text) {
  const areas = new Map();
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.charAt(0) !== ":") continue;
    const bytes = _hexDecodeAscii(line.slice(1));
    if (bytes.length < 5) throw new Error("Intel HEX line too short");
    const len = bytes[0];
    const addr = (bytes[1] << 8) | bytes[2];
    const recType = bytes[3];
    const data = bytes.subarray(4, 4 + len);
    const cs = bytes[4 + len];
    const body = bytes.subarray(0, 4 + len);
    if (_ihexLineChecksum(body) !== cs) throw new Error("Intel HEX checksum mismatch");
    if (recType === 0x00) {
      _ihexInsert(areas, addr, data);
    } else if (recType === 0x01) {
      break;
    } else if (recType === 0x02) {
      /* stcgal 仅记录 mode，数据地址仍用记录内 16 位地址 */
    } else if (recType === 0x03) {
      /* start segment address */
    } else if (recType === 0x04) {
      /* linear address — stcgal 对 type 00 也不加 base，此处保持一致 */
    } else if (recType === 0x05) {
      /* start linear address */
    } else {
      throw new Error(`Unsupported Intel HEX record type 0x${recType.toString(16)}`);
    }
  }
  return _ihexExtract(areas, 0);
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
      /** 差尾几个字节时缩短轮询间隔，便于 CH340 尾包一到就读走 */
      const shortage = n - this.buf.length;
      await sleep(shortage <= 8 ? 3 : 10);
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
      } else if (lastGrowAt != null && L < n) {
        const shortage = n - L;
        /** CH340 + Web Serial 常见：整帧已收齐前 54/55 字节后尾字节晚到 >2s；尾段单独放宽 */
        const idleLimit =
          shortage > 0 && shortage <= 8 ? Math.max(idleMs, 5500) : idleMs;
        if (Date.now() - lastGrowAt > idleLimit) {
          throw new Error("read timeout");
        }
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
    this.dataBits = options.dataBits === 7 ? 7 : 8;
    this.stopBits = options.stopBits === 2 ? 2 : 1;
    this.parity = options.parity === "even" || options.parity === "odd" ? options.parity : "none";
    this.flowControl = options.flowControl === "hardware" ? "hardware" : "none";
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
    this.eepromSize = 0;
    /** 状态包 option 字节，烧写末尾 program_options 使用 */
    this.msr = 0;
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
    // pulse() 每 ~30ms 发单字节 0x7F，字节日志会刷屏；其它 TX 仍照常记录
    const isIspPulseByte = u8.length === 1 && u8[0] === 0x7f;
    if (!isIspPulseByte) this._byteLine("TX", u8);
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

  _serialOpenOptions(baudRate) {
    return {
      baudRate,
      dataBits: this.dataBits,
      stopBits: this.stopBits,
      parity: this.parity,
      flowControl: this.flowControl,
    };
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
    this._trace(
      `open: 正在打开串口 ${portHint} baud=${this.baudHandshake} dataBits=${this.dataBits} parity=${this.parity} stopBits=${this.stopBits} flow=${this.flowControl}`,
    );
    await port.open(this._serialOpenOptions(this.baudHandshake));
    this.currentBaud = this.baudHandshake;
    await this._attachStreams();
    await sleep(40);
    if (this.rx && this.rx.buf.length) {
      const n = this.rx.clear();
      this._trace(`open: 已丢弃打开后 RX 残留 ${n} 字节（避免与下一次 ISP 帧错位拼接）`);
    }
    this._trace(
      `open: 已打开 readable/writable 泵已启动；实际 baudRate=${port.baudRate ?? "?"}` +
        "（若 COM 对但无数据，优先查 RX/TX 是否交叉、GND、以及冷启动时机）",
    );
  }

  /**
   * 握手两阶段波特常相同（如 19200），跳过重开时仍要让 _pump 合并块，并避免与下一帧读竞态。
   */
  async _setBaud(baud) {
    if (!this.port) throw new Error("port not open");
    if (this.currentBaud === baud) {
      this._trace(`_setBaud: 已是 ${baud}，跳过重开`);
      await sleep(8);
      return;
    }
    this._trace(`_setBaud: 关闭并重开为 ${baud} baud`);
    await this.port.close();
    await this.port.open(this._serialOpenOptions(baud));
    this.currentBaud = baud;
    await this._attachStreams();
    this._trace(`_setBaud: 完成，当前 baudRate=${this.port.baudRate ?? "?"}`);
  }

  /**
   * 主机已收齐一帧、尚未发下一包时，MCU 不应再吐数据；RX 残留多为 CH340 分包/噪声，不清会错位到下一帧。
   * 先短暂等待再清，避免尾字节刚进 USB 队列就被当成「残留」误清。
   */
  async _drainHandshakeGap(ctx) {
    await sleep(15);
    if (!this.rx || !this.rx.buf.length) return;
    const n = this.rx.clear();
    this._trace(`${ctx}: 静默期丢弃 RX ${n} 字节`);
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
          this._trace(
            `readPacket: 方向字节 0x${packet[2].toString(16).toUpperCase().padStart(2, "0")} 非 68`,
          );
          this._dump(packet, true);
          throw new StcFramingError("incorrect packet direction magic");
        }
      }
      packet = u8concat(packet, await this.rx.readN(2, timeoutMs));
      const packetLen = readU16BE(packet, 3);
      const rest = packetLen - 3;
      if (rest < 1 || rest > 2048) {
        this._trace(`readPacket: 非法长度字段 packetLen=${packetLen} rest=${rest}，丢弃重同步`);
        throw new StcFramingError("invalid packet length field");
      }
      const maxBulkMs = Math.max(35000, timeoutMs * 6);
      /**
       * 小包：一次 readN(rest) 从队列连续取齐，避免「先 54 再 1」在部分 CH340/Web Serial 上分两次读时尾字节永远不进第二段等待（日志卡在「单独等尾字节」）。
       * 时限给足（≥30s），由整段总超时控制。
       */
      const smallFrame = rest <= 768;
      if (smallFrame) {
        const bulkMs = Math.min(maxBulkMs, Math.max(30000, timeoutMs * 8));
        this._trace(
          `readPacket: 剩余 ${rest} 字节 — 一次读满（最长 ${bulkMs}ms）；当前 RX ${this.rx.buf.length} 字节`,
        );
        packet = u8concat(packet, await this.rx.readN(rest, bulkMs));
        this._trace(`readPacket: 已收齐帧体 ${rest} 字节`);
      } else {
        const idleMs = Math.min(5000, Math.max(1200, Math.min(timeoutMs, 3500)));
        this._trace(`readPacket: 剩余 ${rest} 字节 — readNIdle idle=${idleMs}ms`);
        packet = u8concat(packet, await this.rx.readNIdle(rest, idleMs, maxBulkMs));
      }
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
    /**
     * stc89.py：write(0x7F) → sleep(0.03) → 立刻 inWaiting()，无数据则马上再发，约 30ms+ 一轮。
     * 若此处对首字节 readN(1, 200)，无 RX 时会空等 200ms，0x7F 过稀（~4/s），部分板子/CH340 下难进 ISP。
     * 用短超时 + 与 sleep 合计约一帧时间，贴近 pyserial 节奏。
     */
    const peekFirstByteMs = 45;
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
        const peek = await this.rx.readN(1, peekFirstByteMs);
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
    this.msr = sp[19];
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
      this.eepromSize = known.eepromSize ?? 0;
    } else {
      this.modelName = "UNKNOWN";
      this.codeSize = 0;
      this.eepromSize = 0;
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
    await this._drainHandshakeGap("handshake 8F 应答后");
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
    await this._drainHandshakeGap("handshake 8E 应答后");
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
      await this._drainHandshakeGap(`handshake ping ${i + 1}/4 应答后`);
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

  /**
   * 按 stc89.py / Stc89Protocol：握手后整片写入（128 字节/块）并校验应答。
   * @param {Uint8Array} data 已对齐、长度与擦除范围一致
   */
  async programFlash(data) {
    const tmo = this._defaultReadTimeout ?? 15000;
    const n = data.length;
    this._trace(`programFlash: ${n} bytes, block=${PROGRAM_BLOCKSIZE}`);
    this.log(`写入 Flash（${n} 字节）…`);
    for (let i = 0; i < n; i += PROGRAM_BLOCKSIZE) {
      const pkt = new Uint8Array(PROGRAM_BLOCKSIZE + 7);
      pkt[0] = 0;
      pkt[1] = 0;
      pkt[2] = 0;
      pkt.set(packU16BE(i), 3);
      pkt.set(packU16BE(PROGRAM_BLOCKSIZE), 5);
      const slice = data.subarray(i, i + PROGRAM_BLOCKSIZE);
      pkt.set(slice, 7);
      let csum = 0;
      for (let j = 7; j < pkt.length; j++) csum += pkt[j];
      csum &= 0xff;
      await this.writePacket(pkt);
      const response = await this.readPacket(tmo);
      if (!response.length || response[0] !== 0x80) {
        throw new StcProtocolError("incorrect magic in write packet");
      }
      if (response.length < 2 || response[1] !== csum) {
        throw new StcProtocolError("verification checksum mismatch");
      }
    }
    this.log("写入 Flash 完成。");
  }

  async programOptions() {
    const tmo = this._defaultReadTimeout ?? 15000;
    this._trace(`programOptions: msr=0x${(this.msr & 0xff).toString(16)}`);
    this.log("写入选项字节…");
    const pkt = new Uint8Array([0x8d, this.msr & 0xff, 0xff, 0xff, 0xff]);
    await this.writePacket(pkt);
    const response = await this.readPacket(tmo);
    if (!response.length || response[0] !== 0x8d) {
      throw new StcProtocolError("incorrect magic in option packet");
    }
    this.log("选项字节已写入。");
  }

  /**
   * 与 stc89.py run_program 一致：截断/补 FF 对齐 512、握手、按镜像长度擦除、写入、写选项、断开。
   * @param {Uint8Array} bindata
   * @param {number | null} codeSizeOverride 非空时 EEPROM 容量按 0 处理（仅按该代码区截断）
   */
  async runProgram(bindata, codeSizeOverride) {
    const codeSize =
      codeSizeOverride != null && codeSizeOverride > 0 ? codeSizeOverride : this.codeSize;
    const eeSize = codeSizeOverride != null && codeSizeOverride > 0 ? 0 : this.eepromSize;
    if (!codeSize) {
      throw new StcProtocolError(
        `未知 Magic 0x${this.mcuMagic.toString(16).toUpperCase().padStart(4, "0")}，请在页面填写「代码区字节数」后再烧写。`,
      );
    }
    let buf = bindata instanceof Uint8Array ? bindata : new Uint8Array(bindata);
    if (buf.length > codeSize) {
      this.log("警告: 镜像长度超过代码区，可能已进入 EEPROM 段（与 stcgal 行为一致）。");
    }
    if (buf.length > codeSize + eeSize) {
      this.log("警告: 镜像过长已截断至 代码区+EEPROM。");
      buf = buf.subarray(0, codeSize + eeSize);
    }
    const rem = buf.length % 512;
    if (rem !== 0) {
      const pad = 512 - rem;
      const next = new Uint8Array(buf.length + pad);
      next.set(buf);
      next.fill(0xff, buf.length);
      buf = next;
    }
    this._trace(`runProgram: 最终镜像 ${buf.length} 字节（含 512 对齐填充）`);
    try {
      await this.handshake();
      await this.eraseFlash(buf.length);
      await this.programFlash(buf);
      await this.programOptions();
    } finally {
      try {
        await this.disconnect();
      } catch (_) {}
    }
  }

  /**
   * @param {string} hexText Intel HEX 文本
   * @param {number | null} codeSizeOverride
   */
  async runProgramFromHexText(hexText, codeSizeOverride) {
    const raw = parseIntelHex(hexText);
    if (!raw.length) {
      throw new Error("Intel HEX 解析结果为空，请检查文件内容。");
    }
    this.log(`已解析 Intel HEX：${raw.length} 字节。`);
    await this.runProgram(raw, codeSizeOverride);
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
