#!/usr/bin/env node
// Local relay server for the PetitPlanet capture client.
//
// Speaks the same newline-delimited JSON tunnel protocol as the old remote
// relay (s2.iris1337.org:9443), but runs on this PC:
//
//   client (local-proxy.js) --TCP/TLS--> this process --UDP--> real game server
//
// Protocol (one JSON object per line):
//   C->S  {"type":"hello","token":"..."}
//   S->C  {"type":"welcome","version":1}  |  {"type":"error","message":"..."}
//   C->S  {"type":"c2s","src","sport","dst","dport","data":base64}
//   S->C  {"type":"s2c","src","sport","dst","dport","data":base64}
//   C->S  {"type":"status"}
//   S->C  {"type":"status", ...counters }
//
// The UDP payloads are forwarded verbatim in both directions; the game's own
// KCP/protobuf session stays end-to-end between the game client and the game
// server. Forwarded packets are also handed to an optional decoder hook
// (server/src/decoder.js) which may inspect them to feed the local map.
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecoder } from './decoder.js';
import { parseSegments, CMD_PUSH, SEG_HEADER_SIZE } from './kcp.js';
import { createPage } from './page.js';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HEREDIR, '..', '..');
const CONFIG_PATH = path.join(ROOT, 'client-config.json');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9443;
const FLOW_IDLE_MS = 120000;
// 与 client/local-proxy.js 的 RESERVED_SRC_PORT_* 保持一致：
// 本地代理的 WinDivert 过滤器会排除这个源端口区间，防止 relay 自己的
// 出口 UDP 包被代理当成游戏流量再次拦截（曾造成自循环风暴）。
const UDP_BIND_PORT_DEFAULT = 40000;

const HELP = `
本机 relay 服务端（替代 s2.iris1337.org:9443）

用法:
  node server/src/relay.js [选项]

参数:
  --host <addr>        监听地址，默认 127.0.0.1（只允许本机）
  --port <port>        监听端口，默认 9443
  --token <token>      hello 鉴权 token；默认读 client-config.json
  --config <file>      client-config.json 路径
  --plain              明文 TCP（默认，仅本机回环使用）
  --tls-cert <file>    TLS 证书 PEM（提供后启用 TLS）
  --tls-key <file>     TLS 私钥 PEM
  --flow-idle-ms <ms>  UDP 流转空闲回收时间，默认 ${FLOW_IDLE_MS}
  --udp-bind-port <p>  本机 relay 出口 UDP 端口，默认 ${UDP_BIND_PORT_DEFAULT}
                       必须落在 WinDivert 过滤排除区间 40000-40099 内
                       否则 relay 自己发给游戏服务器的包会被本地代理再次拦截
  --http-port <port>   本机地图/状态页端口，默认 8787；0 关闭
  --dump <file>        把所有转发的 UDP 负载记录为 JSONL（分析用）
  --region <id>        游戏区服：america | europe | asia | tw-hk-mo | china（标签/自动检测提示）
  --verbose, -v        打印每一帧解码详情
  --no-decoder         不解析 KCP/帧/协议
  -h, --help
`.trim();

function parsePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label} must be a valid port`);
  return port;
}

const KEY_MODE_FILE = path.join(HEREDIR, '..', 'key-mode.json');

export function readManualKeyMode() {
  try {
    const j = JSON.parse(fs.readFileSync(KEY_MODE_FILE, 'utf8'));
    if (j && j.manual === true) return true;
  } catch { /* fall back to config */ }
  try {
    const cfg = loadConfig(CONFIG_PATH);
    return String(cfg.keyMode || 'auto').toLowerCase() === 'manual';
  } catch { return false; }
}

function writeManualKeyMode(manual) {
  try { fs.writeFileSync(KEY_MODE_FILE, JSON.stringify({ manual: manual === true }) + '\n', 'utf8'); } catch { /* best effort */ }
}

// Accepts raw .bin, hex text, base64 text, or read-key JSON ({ "key1": "<base64>" }).
function checkedKeyLength(b) {
  if (!b || b.length < 16 || b.length > 65536) {
    throw new Error('Invalid key length: ' + (b ? b.length : 0) + ' bytes (expected 16 to 65536 bytes)');
  }
  return b;
}

export function parseKeyBytes(raw) {
  // Domain contract: returns a validated key Buffer of 16..65536 bytes or throws.
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || '');
  if (!bytes.length) throw new Error('Key data is empty');
  const text = bytes.toString('utf8').trim();
  if (text.startsWith('{')) {
    let parsedJson = null;
    try { parsedJson = JSON.parse(text); } catch { /* not JSON */ }
    if (parsedJson && typeof parsedJson.key1 === 'string') {
      return checkedKeyLength(Buffer.from(parsedJson.key1.trim(), 'base64'));
    }
  }
  const chars = Array.from(text);
  const hasNonTextByte = chars.some((c) => {
    const code = c.charCodeAt(0);
    return code !== 32 && code !== 9 && code !== 10 && code !== 13 && (code < 32 || code > 126);
  });
  if (hasNonTextByte) return checkedKeyLength(bytes);
  const noWs = chars.filter((c) => c.charCodeAt(0) > 32).join('');
  const hexPart = noWs.split('0x').join('').split('0X').join('');
  const allHex = hexPart.length >= 32 && hexPart.length % 2 === 0 && Array.from(hexPart).every((c) => '0123456789abcdefABCDEF'.includes(c));
  if (allHex) return checkedKeyLength(Buffer.from(hexPart, 'hex'));
  const b64Body = noWs.replace(/=+$/, '');
  if (b64Body.length >= 32 && /^[A-Za-z0-9+/]+$/.test(b64Body)) {
    return checkedKeyLength(Buffer.from(noWs, 'base64'));
  }
  return checkedKeyLength(bytes);
}
function loadConfig(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function makeStatus(counters) {
  return {
    type: 'status',
    gameFrames: counters.gameFrames,
    kcpPackets: counters.kcpPackets,
    kcpMessages: counters.kcpMessages,
    kcpPending: counters.kcpPending,
    kcpResyncs: counters.kcpResyncs,
    kcpAckSkips: counters.kcpAckSkips,
    flows: counters.flows,
    phase2Ready: counters.phase2Ready,
    sceneId: counters.sceneId,
    commands: counters.commands,
    decodeErrors: counters.decodeErrors,
    creatures: counters.creatures,
    sceneResets: counters.sceneResets,
    opaqueSync: counters.opaqueSync,
    staminaPoints: counters.staminaPoints,
    staminaLimit: counters.staminaLimit,
    staminaSource: counters.staminaSource,
    unhandledCommands: counters.unhandledCommands,
  };
}

function freshCounters() {
  return {
    gameFrames: 0, kcpPackets: 0, kcpMessages: 0, kcpPending: 0,
    kcpResyncs: 0, kcpAckSkips: 0, flows: 0, phase2Ready: false,
    sceneId: null, commands: {}, decodeErrors: 0, creatures: 0,
    sceneResets: 0, opaqueSync: 0, staminaPoints: 0, staminaLimit: 0,
    staminaSource: 'none', unhandledCommands: {},
  };
}

export function createRelay(args) {
  const counters = freshCounters();
  const total = { packetsIn: 0, packetsOut: 0, bytesIn: 0, bytesOut: 0 };
  // Frames queued for the next client->server UDP datagram. The decoder's
  // auto-capture / auto-eat logic builds a game frame and calls onInject();
  // the relay appends it to the payload of the next c2s KCP message (a second
  // frame in the same KCP message is parsed sequentially by the game server).
  const pendingInjections = [];
  let flushInjections = null;
  const enqueueInjection = (frame) => {
    if (!frame || !frame.length) return;
    pendingInjections.push(frame);
    // Do not drop crafted frames. The old cap of 5 silently discarded attacks
    // and gather requests whenever the UDP socket callback lagged.
    if (pendingInjections.length > 200) pendingInjections.shift();
    if (decoder?.debugState?.enabled) {
      try {
        const cmd = frame.length >= 4 ? frame.readUInt16BE(2) : -1;
        decoder.onRelayEvent?.(`enqueue inject cmd=${cmd} len=${frame.length} queue=${pendingInjections.length}`);
      } catch { /* ignore */ }
    }
    // Send right away when we already know the active KCP stream metadata;
    // otherwise the next client packet flushes the queue.
    if (flushInjections) flushInjections();
  };
  let lastClientSeg = null;
  let lastInjectTarget = null;

  // KCP sequence rewriting for injected client->server frames. Injected
  // messages get their own sn inserted into the client's send sequence, and
  // every later client sn is shifted up by the number of insertions; server
  // s2c `una` values are shifted back down before reaching the client. This
  // keeps both endpoints' KCP streams contiguous, so injections never make the
  // server discard a real client frame (e.g. the 5002/5014 scene-load acks).
  let c2sSnConv = null;
  let serverSnHigh = null;
  const c2sSnMap = new Map();
  const injectedSns = [];
  // Server->client KCP segments that belong to a hidden stealth-resync scene
  // packet (5041/5001/5040/5022/5015/5027/...). We cannot simply drop the
  // datagram: the client's KCP would keep the sn gap or the server would
  // retransmit the missing fragment later and the 5001 would leak through
  // (triggering the loading screen). Instead every hidden segment is replaced
  // by a harmless empty 5017 notify with the SAME KCP sn, so the client's KCP
  // stream stays contiguous and ACKs it normally.
  const hiddenServerSns = new Map();
  let hiddenWireCache = null;
  let hiddenWireCacheAt = 0;
  const hiddenServerCmd = (cmd) => (cmd >= 5000 && cmd < 5100) || cmd === 903;
  const makeReplacementSeg = (seg, data) => {
    const out = Buffer.alloc(SEG_HEADER_SIZE + data.length);
    out.writeUInt32LE(seg.conv >>> 0, 0);
    out.writeUInt32LE(seg.token >>> 0, 4);
    out[8] = CMD_PUSH;
    out[9] = 0; // frg: standalone complete KCP message
    out.writeUInt16LE(seg.wnd, 10);
    out.writeUInt32LE(seg.ts >>> 0, 12);
    out.writeUInt32LE(seg.sn >>> 0, 16);
    out.writeUInt32LE(seg.una >>> 0, 20);
    out.writeUInt32LE(data.length, 24);
    out.writeUInt32LE(0, 28);
    data.copy(out, SEG_HEADER_SIZE);
    return out;
  };
  const rewriteHiddenServerSegments = (payload, hideScene) => {
    if (!decoder?.peekServerCmd || !decoder?.harmlessWireFrame) return payload;
    let parsed = null;
    try { parsed = parseSegments(payload); } catch { return payload; }
    if (!parsed || !parsed.segments.length) return payload;
    const now = Date.now();
    if (hiddenServerSns.size > 2000) {
      for (const [sn, exp] of hiddenServerSns) if (exp <= now) hiddenServerSns.delete(sn);
    }
    let changed = false;
    const parts = [];
    const debugOn = decoder?.debugState?.enabled === true;
    for (const seg of parsed.segments) {
      const raw = payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len);
      let hidden = false;
      if (seg.cmd === CMD_PUSH) {
        const exp = hiddenServerSns.get(seg.sn);
        if (exp && exp > now) hidden = true;
        else if (hideScene) {
          const cmd = decoder.peekServerCmd(seg.data);
          if (cmd !== null && hiddenServerCmd(cmd)) {
            hidden = true;
            hiddenServerSns.set(seg.sn, now + 15000);
            for (let k = 1; k <= seg.frg; k += 1) hiddenServerSns.set((seg.sn + k) >>> 0, now + 15000);
            if (debugOn) {
              try {
                decoder.onRelayEvent?.(`hide s2c cmd=${cmd} sn=${seg.sn} frg=${seg.frg} len=${seg.len} -> replaced with noop 5017`);
              } catch { /* ignore */ }
            }
          }
        }
      }
      if (hidden) {
        if (!hiddenWireCache || now - hiddenWireCacheAt > 5000) {
          hiddenWireCache = decoder.harmlessWireFrame();
          hiddenWireCacheAt = now;
        }
        changed = true;
        parts.push(makeReplacementSeg(seg, hiddenWireCache));
      } else {
        parts.push(raw);
      }
    }
    return changed ? Buffer.concat(parts) : payload;
  };
  const resetSnState = (conv) => {
    c2sSnConv = conv;
    serverSnHigh = null;
    c2sSnMap.clear();
    injectedSns.length = 0;
    lastClientSeg = null;
    lastInjectTarget = null;
  };
  const countInjectedBelow = (una) => {
    let lo = 0, hi = injectedSns.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (injectedSns[mid] < una) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  const rewriteClientPayload = (payload) => {
    let parsed = null;
    try { parsed = parseSegments(payload); } catch { /* ignore */ }
    if (!parsed || !parsed.segments.length) return { payload, maxServerSn: null, seg: null };
    const pushSegs = parsed.segments.filter((s) => s.cmd === CMD_PUSH);
    const firstConv = parsed.segments[0].conv;
    if (c2sSnConv === null) c2sSnConv = firstConv;
    else if (firstConv !== c2sSnConv) resetSnState(firstConv);
    let out = payload;
    let changed = false;
    if (pushSegs.length) {
      out = Buffer.from(payload);
      const offset = injectedSns.length;
      for (const seg of pushSegs) {
        let serverSn = c2sSnMap.get(seg.sn);
        if (serverSn === undefined) {
          serverSn = (seg.sn + offset) >>> 0;
          c2sSnMap.set(seg.sn, serverSn);
          if (c2sSnMap.size > 8192) {
            const oldest = c2sSnMap.keys().next().value;
            if (oldest !== undefined) c2sSnMap.delete(oldest);
          }
        }
        if (serverSnHigh === null || serverSn > serverSnHigh) serverSnHigh = serverSn;
        if (serverSn !== seg.sn) {
          out.writeUInt32LE(serverSn, seg.pos + 16);
          changed = true;
        }
      }
    }
    return { payload: changed ? out : payload, seg: parsed.segments[parsed.segments.length - 1] };
  };
  const rewriteServerPayload = (payload) => {
    if (!injectedSns.length) return payload;
    let parsed = null;
    try { parsed = parseSegments(payload); } catch { /* ignore */ }
    if (!parsed || !parsed.segments.length) return payload;
    if (c2sSnConv !== null && parsed.segments[0].conv !== c2sSnConv) return payload;
    let out = null;
    for (const seg of parsed.segments) {
      const shifted = Math.max(0, seg.una - countInjectedBelow(seg.una));
      if (shifted === seg.una) continue;
      if (!out) out = Buffer.from(payload);
      out.writeUInt32LE(shifted >>> 0, seg.pos + 20);
    }
    return out || payload;
  };
  let decoder = args.decoder === false ? null
    : (args.decoder && typeof args.decoder === 'object' ? args.decoder
      : createDecoder({
        verbose: args.verbose === true,
        log: (line) => console.log(line),
        onInject: enqueueInjection,
        stateFile: args.stateFile,
        keyFile: args.keyFile,
        region: args.region || null,
        onKeyDerived: (sessionKey) => {
          try {
            fs.writeFileSync(path.join(HEREDIR, '..', 'keys-key1.bin'), sessionKey);
            console.log('[relay] stored traffic-derived session key K0 (' + sessionKey.length + 'B)');
          } catch { /* ignore */ }
        },
      }));

  let session = null;
  let closed = false;
  let pageHandle = null;
  let dumpStream = null;
  if (args.dump) {
    dumpStream = fs.createWriteStream(args.dump, { flags: 'a' });
    console.log(`[relay] 原始流量记录 -> ${args.dump}`);
  }

  const dumpPacket = (direction, info) => {
    if (!dumpStream) return;
    try {
      dumpStream.write(`${JSON.stringify({
        at: Date.now(), dir: direction,
        src: info.src, sport: info.sport, dst: info.dst, dport: info.dport,
        len: info.payload.length,
        data: info.payload.toString('base64'),
      })}
`);
    } catch { /* ignore disk errors */ }
  };

  const touchDecoder = (direction, info) => {
    dumpPacket(direction, info);
    if (!decoder) return;
    try {
      if (direction === 'c2s') decoder.onClientPacket?.(info);
      else decoder.onServerPacket?.(info);
    } catch (error) {
      process.stderr.write(`[relay] decoder error: ${error.message}
`);
    }
  };

  // Build a standalone client->server KCP datagram carrying `frame` as a new
  // message: reuses the conv/token/wnd/una of the last real client segment and
  // takes the client's next send sequence number (the client's own next
  // message with that sn is then treated as a duplicate by the server, which
  // only loses one ordinary sync frame).
  const buildInjectDatagram = (meta, sn, frame) => {
    const out = Buffer.alloc(SEG_HEADER_SIZE + frame.length);
    out.writeUInt32LE(meta.conv >>> 0, 0);
    out.writeUInt32LE(meta.token >>> 0, 4);
    out[8] = CMD_PUSH;
    out[9] = 0;
    out.writeUInt16LE(meta.wnd & 0xffff, 10);
    out.writeUInt32LE(meta.ts >>> 0, 12);
    out.writeUInt32LE(sn >>> 0, 16);
    out.writeUInt32LE(meta.una >>> 0, 20);
    out.writeUInt32LE(frame.length, 24);
    out.writeUInt32LE(0, 28);
    frame.copy(out, SEG_HEADER_SIZE);
    return out;
  };

  flushInjections = () => {
    if (!pendingInjections.length) return;
    if (!udpSocket || !lastClientSeg || !lastInjectTarget) return;
    if (serverSnHigh === null || c2sSnConv === null) return;
    if (decoder?.isSceneLoadingNow && decoder.isSceneLoadingNow()
        && !(decoder?.allowInjectWhileSceneLoading && decoder.allowInjectWhileSceneLoading())) return;
    const { dst, dport } = lastInjectTarget;
    while (pendingInjections.length) {
      const frame = pendingInjections.shift();
      const sn = (serverSnHigh + 1) >>> 0;
      serverSnHigh = sn;
      injectedSns.push(sn);
      const wire = decoder?.xorOut ? decoder.xorOut(frame) : frame;
      const datagram = buildInjectDatagram(lastClientSeg, sn, wire);
      udpSocket.send(datagram, dport, dst, (error) => {
        if (error) process.stderr.write(`[relay] inject send ${dst}:${dport}: ${error.message}\n`);
        else console.log(`[relay] injected ${frame.length}B frame sn=${sn}`);
      });
    }
  };

  const sendLine = (socket, obj) => {
    if (socket.destroyed || !socket.writable) return;
    try { socket.write(`${JSON.stringify(obj)}\n`); } catch { /* peer gone */ }
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    stopAllFlows();
    try { server?.close(); } catch { /* ignore */ }
    try { pageHandle?.server?.close(); } catch { /* ignore */ }
    try { dumpStream?.end(); } catch { /* ignore */ }
  };

  // 所有转发共用同一个出口 UDP socket（绑定到固定端口），避免游戏
  // 重连/新建 socket 时每个流都开一个 dgram socket 导致本机临时端口耗尽；
  // 服务器回包按 conv/token（KCP 头或控制包头）匹配回原流。
  const flows = new Map();
  let udpSocket = null;
  let udpPromise = null;

  const describePayload = (buf) => {
    // kcpnet 32 字节数据包头：[0]conv u32le [4]token u32le [8]cmd (0x51 PUSH/0x52 ACK/0x53 WASK/0x54 WINS)
    if (buf.length >= 32) {
      const cmd = buf[8];
      if (cmd >= 0x51 && cmd <= 0x54) {
        return { kind: 'kcp', conv: buf.readUInt32LE(0), token: buf.readUInt32LE(4) };
      }
    }
    // kcpnet 20 字节控制包：[0..3]type [4..7]conv [8..11]token ...
    if (buf.length >= 12 && (buf[0] === 0 && buf[1] === 0)) {
      return { kind: 'ctrl', conv: buf.readUInt32LE(4), token: buf.readUInt32LE(8) };
    }
    return { kind: 'raw', conv: null, token: null };
  };

  const onUdpReply = (payload, rinfo) => {
    const meta = describePayload(payload);
    let best = null;
    let latest = null;
    for (const flow of flows.values()) {
      if (flow.dst !== rinfo.address || flow.dport !== rinfo.port) continue;
      if (!latest || flow.lastSeen > latest.lastSeen) latest = flow;
      const sameConv = meta.conv !== null && flow.conv === meta.conv && flow.token === meta.token;
      const sameToken = meta.token !== null && flow.token === meta.token;
      if (sameConv || (meta.kind !== 'kcp' && sameToken)) {
        if (!best || flow.lastSeen > best.lastSeen) best = flow;
      }
    }
    const flow = best || latest;
    if (!flow) return;
    flow.lastSeen = Date.now();
    total.packetsOut += 1;
    total.bytesOut += payload.length;
    const outPayload = rewriteServerPayload(payload);
    const pkt = {
      src: flow.dst, sport: flow.dport, // game server -> game client
      dst: flow.src, dport: flow.sport,
      data: outPayload.toString('base64'),
    };
    // Sample stealth state BEFORE the decoder processes this datagram: a
    // fragmented scene message must have every fragment hidden, even the ones
    // that do not complete a frame yet.
    const hideScene = decoder?.isStealthHideNow ? decoder.isStealthHideNow() : false;
    touchDecoder('s2c', { ...pkt, payload: outPayload, family: 'udp4' });
    let clientPayload = outPayload;
    try { clientPayload = rewriteHiddenServerSegments(outPayload, hideScene); } catch { /* keep original on error */ }
    if (clientPayload !== outPayload) pkt.data = clientPayload.toString('base64');
    if (decoder?.consumeSuppressServerFrame) decoder.consumeSuppressServerFrame();
    // A real visible scene load just started: drop stale queued injections so
    // they cannot land on top of the client's enter-scene handshake.
    if (!hideScene && !(decoder?.isStealthHideNow && decoder.isStealthHideNow())
        && decoder?.isSceneLoadingNow && decoder.isSceneLoadingNow()) pendingInjections.length = 0;
    sendLine(flow.client, { type: 's2c', ...pkt });
  };

  const getUdp = () => {
    if (udpPromise) return udpPromise;
    udpPromise = new Promise((resolve) => {
      const bindAt = (port, allowFallback) => {
        const socket = dgram.createSocket('udp4');
        const onBindError = (error) => {
          process.stderr.write(`[relay] udp 绑定 ${port} 失败: ${error.message}\n`);
          try { socket.close(); } catch { /* ignore */ }
          if (allowFallback) bindAt(0, false);
        };
        socket.once('error', onBindError);
        socket.bind(port, () => {
          socket.removeListener('error', onBindError);
          socket.on('error', (error) => process.stderr.write(`[relay] udp: ${error.message}\n`));
          socket.on('message', onUdpReply);
          udpSocket = socket;
          console.log(`[relay] 共享 UDP 出口已绑定端口 ${socket.address().port}`);
          resolve(socket);
        });
      };
      bindAt(args.udpBindPort ?? UDP_BIND_PORT_DEFAULT, true);
    });
    return udpPromise;
  };

  const stopAllFlows = () => {
    flows.clear();
    counters.flows = 0;
    try { udpSocket?.close(); } catch { /* ignore */ }
    udpSocket = null;
    udpPromise = null;
  };

  const closeFlow = (key) => {
    if (!flows.delete(key)) return;
    counters.flows = flows.size;
  };

  const touchFlow = (client, message, payload) => {
    const key = `${message.src}|${message.sport}|${message.dst}|${message.dport}`;
    const now = Date.now();
    let flow = flows.get(key);
    if (!flow) {
      flow = {
        key,
        src: message.src, sport: message.sport,
        dst: message.dst, dport: message.dport,
        conv: null, token: null,
        lastSeen: now,
        client,
      };
      flows.set(key, flow);
      counters.flows = flows.size;
    }
    flow.lastSeen = now;
    flow.client = client;
    const meta = describePayload(payload);
    if (meta.conv !== null) flow.conv = meta.conv;
    if (meta.token !== null) flow.token = meta.token;
    return flow;
  };

  const handleMessage = (client, line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (!session.authed) {
      if (message.type !== 'hello') {
        sendLine(client, { type: 'error', message: 'expected hello' });
        client.destroy();
        return;
      }
      if (args.token && message.token !== args.token) {
        sendLine(client, { type: 'error', message: 'invalid token' });
        client.destroy();
        return;
      }
      session.authed = true;
      session.token = message.token;
      sendLine(client, { type: 'welcome', version: 1 });
      console.log(`[relay] 客户端已认证 ${client.remoteAddress}:${client.remotePort}`);
      return;
    }
    if (message.type === 'c2s') {
      const { src, sport, dst, dport } = message;
      const payload = Buffer.from(message.data || '', 'base64');
      if (!src || !dst || !payload.length) return;
      if (!Number.isInteger(sport) || !Number.isInteger(dport)) return;
      touchFlow(client, { src, sport, dst, dport }, payload);
      total.packetsIn += 1;
      total.bytesIn += payload.length;
      touchDecoder('c2s', {
        src, sport, dst, dport, payload, family: 'udp4',
      });
      const rewritten = rewriteClientPayload(payload);
      if (rewritten.seg) {
        lastClientSeg = rewritten.seg;
        lastInjectTarget = { dst, dport };
      }
      getUdp().then((socket) => {
        socket.send(rewritten.payload, dport, dst, (error) => {
          if (error) { process.stderr.write(`[relay] udp send ${dst}:${dport}: ${error.message}
`); return; }
          if (flushInjections) flushInjections();
        });
      });
      return;
    }
    if (message.type === 'key') {
      // Packet XOR table measured from the live game by the (elevated) client.
      const key = Buffer.from(typeof message.key === 'string' ? message.key : '', 'base64');
      if (key.length) {
        decoder?.setKey?.(key);
        try { fs.writeFileSync(path.join(HEREDIR, '..', 'keys-key1.bin'), key); } catch { /* ignore */ }
        console.log(`[relay] decoder XOR key updated (${key.length}B, flag=${message.flag ?? '?'})`);
      }
      return;
    }
    if (message.type === 'status') {
      if (decoder?.snapshot) {
        try { Object.assign(counters, decoder.snapshot()); } catch { /* ignore */ }
      }
      sendLine(client, makeStatus(counters));
      return;
    }
  };

  let server = null;
  const onConnection = (socket) => {
    const client = socket;
    session = { authed: false, socket: client };
    let buffer = '';
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line) handleMessage(client, line);
      }
    });
    client.on('error', (error) => {
      process.stderr.write(`[relay] client error: ${error.message}\n`);
    });
    client.on('close', () => {
      for (const [key, flow] of flows) {
        if (flow.client === client) closeFlow(key);
      }
      if (session?.socket === client) session = null;
    });
  };

  const control = {
    counters,
    setAutoCapture: (opts) => (decoder?.setAutoCapture ? decoder.setAutoCapture(opts) : null),
    captureOnce: (guid) => (decoder?.captureOnce ? decoder.captureOnce(guid) : { ok: false, error: 'decoder not ready' }),
    setStarEvents: (opts) => (decoder?.setStarEvents ? decoder.setStarEvents(opts) : null),
    get starEventsState() { return decoder?.starEventsState || null; },
    startChopJob: (opts) => (decoder?.startChopJob ? decoder.startChopJob(opts) : { ok: false, error: 'decoder not ready' }),
    stopChopJob: () => (decoder?.stopChopJob ? decoder.stopChopJob() : { ok: false, error: 'decoder not ready' }),
    startMiningJob: (opts) => (decoder?.startMiningJob ? decoder.startMiningJob(opts) : { ok: false, error: 'decoder not ready' }),
    stopMiningJob: () => (decoder?.stopMiningJob ? decoder.stopMiningJob() : { ok: false, error: 'decoder not ready' }),
    get autoChopState() { return decoder?.autoChopState || null; },
    get autoMiningState() { return decoder?.autoMiningState || null; },
    setAutoGather: (opts) => (decoder?.setAutoGather ? decoder.setAutoGather(opts) : null),
    get autoGatherState() { return decoder?.autoGatherState || null; },
    setAutoWater: (opts) => (decoder?.setAutoWater ? decoder.setAutoWater(opts) : null),
    get autoWaterState() { return decoder?.autoWaterState || null; },
    startGatherLearn: (category) => (decoder?.startGatherLearn ? decoder.startGatherLearn(category) : null),
    cancelGatherLearn: () => (decoder?.cancelGatherLearn ? decoder.cancelGatherLearn() : null),
    setAutoEat: (opts) => (decoder?.setAutoEat ? decoder.setAutoEat(opts) : null),
    setAutoCook: (opts) => (decoder?.setAutoCook ? decoder.setAutoCook(opts) : null),
    autoSellAll: () => (decoder?.autoSellAll ? decoder.autoSellAll() : null),
    setAutoSellPeriodic: (opts) => (decoder?.setAutoSellPeriodic ? decoder.setAutoSellPeriodic(opts) : null),
    get autoSellState() { return decoder?.autoSellState || null; },
    setAutoRefresh: (opts) => (decoder?.setAutoRefresh ? decoder.setAutoRefresh(opts) : null),
    refreshSceneNow: (opts) => (decoder?.refreshSceneNow ? decoder.refreshSceneNow(opts || {}) : null),
    setRapidSync: (opts) => (decoder?.setRapidSync ? decoder.setRapidSync(opts) : null),
    fastTravelTo: (pointId) => (decoder?.fastTravelTo ? decoder.fastTravelTo(pointId) : { ok: false, error: 'decoder not ready' }),
    setFastTravelLabel: (pointId, label) => (decoder?.setFastTravelLabel ? decoder.setFastTravelLabel(pointId, label) : null),
    deleteFastTravelPoint: (pointId) => (decoder?.deleteFastTravelPoint ? decoder.deleteFastTravelPoint(pointId) : { ok: false, error: 'decoder not ready' }),
    get fastTravelState() { return decoder?.fastTravelState || { points: [] }; },
    triggerRapidSyncNow: () => (decoder?.triggerRapidSyncNow ? decoder.triggerRapidSyncNow() : null),
    inject: enqueueInjection,
    reloadKey: () => {
      try {
        const file = path.join(HEREDIR, '..', 'keys-key1.bin');
        const buf = fs.readFileSync(file);
        if (!buf.length) return { ok: false, error: 'server/keys-key1.bin is empty' };
        if (decoder?.setManualKeyLock) { /* reload explicit by user: apply even when locked */ }
        const applied = decoder?.setKey ? decoder.setKey(buf, 'manual') : false;
        if (!applied && decoder?.setManualKeyLock) {
          decoder.setManualKeyLock(true);
          writeManualKeyMode(true);
          decoder.setKey(buf, 'manual');
        }
        const ks = decoder?.keyState || { length: buf.length };
        return { ok: true, length: buf.length, message: 'Reloaded key from keys-key1.bin (' + buf.length + ' bytes)', manual: ks.manual };
      } catch (error) {
        return { ok: false, error: 'Failed to read server/keys-key1.bin: ' + error.message };
      }
    },
    importKey: (rawBuf) => {
      try {
        const keyBuf = parseKeyBytes(rawBuf);
        if (!keyBuf || keyBuf.length < 16) return { ok: false, error: 'Parsed key length is invalid (' + (keyBuf ? keyBuf.length : 0) + ' bytes)' };
        const file = path.join(HEREDIR, '..', 'keys-key1.bin');
        fs.writeFileSync(file, keyBuf);
        writeManualKeyMode(true);
        if (decoder?.setManualKeyLock) decoder.setManualKeyLock(true);
        if (decoder?.setKey) decoder.setKey(keyBuf, 'manual');
        const sha = crypto.createHash('sha256').update(keyBuf).digest('hex').slice(0, 16);
        return { ok: true, length: keyBuf.length, sha256: sha, manual: true, message: 'Imported key ' + keyBuf.length + ' bytes and enabled manual lock (sha256 ' + sha + '…); takes effect immediately without restarting' };
      } catch (error) {
        return { ok: false, error: 'Key import failed: ' + error.message };
      }
    },
    setManualKeyMode: (enabled) => {
      writeManualKeyMode(enabled === true);
      if (decoder?.setManualKeyLock) decoder.setManualKeyLock(enabled === true);
      return { ok: true, manual: enabled === true, message: enabled ? 'Manual key lock enabled (automatic derivation and proxy updates are blocked)' : 'Manual key lock disabled; automatic traffic-derived K0 is restored' };
    },
    setDebug: (opts) => (decoder?.setDebug ? decoder.setDebug(opts) : null),
    clearDebugLogs: () => (decoder?.clearDebugLogs ? decoder.clearDebugLogs() : null),
  };

  const start = async () => {
    if (args.tlsCert && args.tlsKey) {
      server = tls.createServer({
        cert: fs.readFileSync(args.tlsCert),
        key: fs.readFileSync(args.tlsKey),
      }, onConnection);
      console.log(`[relay] TLS 监听 ${args.host}:${args.port}`);
    } else {
      server = net.createServer(onConnection);
      console.log(`[relay] 明文 TCP 监听 ${args.host}:${args.port}（仅本机使用）`);
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(args.port, args.host, resolve);
    });
    const sweeper = setInterval(() => {
      const cutoff = Date.now() - args.flowIdleMs;
      for (const [key, flow] of flows) {
        if (flow.lastSeen < cutoff) closeFlow(key);
      }
    }, Math.max(1000, Math.min(30000, args.flowIdleMs)));
    sweeper.unref?.();
    if (args.httpPort) {
      try {
        pageHandle = await createPage({
          relay: control, decoder, uid: (loadConfig(args.config).discordUserId || ''),
          host: args.httpHost || DEFAULT_HOST, port: args.httpPort,
        });
        console.log(`[relay] 状态/地图页 http://${args.httpHost || DEFAULT_HOST}:${args.httpPort}/`);
      } catch (error) {
        process.stderr.write(`[relay] 状态页监听失败: ${error.message}\n`);
      }
    }
    return { server, counters, total, decoder };
  };

  return {
    start,
    stop: closeAll,
    counters,
    total,
    control,
    inject: enqueueInjection,
    setDecoder(instance) { decoder = instance; },
    get decoder() { return decoder; },
  };
}

async function main() {
  const config = loadConfig(CONFIG_PATH);
  const args = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    token: config.token || process.env.PP_TUNNEL_TOKEN || null,
    config: CONFIG_PATH,
    plain: true,
    tlsCert: null,
    tlsKey: null,
    flowIdleMs: FLOW_IDLE_MS,
    udpBindPort: UDP_BIND_PORT_DEFAULT,
    region: config.region || null,
    httpPort: 8787,
    httpHost: DEFAULT_HOST,
    dump: null,
    verbose: false,
    decoder: true,
    help: false,
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
      return argv[i];
    };
    if (arg === '--host') args.host = next();
    else if (arg === '--port') args.port = parsePort(next(), '--port');
    else if (arg === '--token') args.token = next();
    else if (arg === '--config') args.config = path.resolve(next());
    else if (arg === '--plain') args.plain = true;
    else if (arg === '--tls-cert') args.tlsCert = path.resolve(next());
    else if (arg === '--tls-key') args.tlsKey = path.resolve(next());
    else if (arg === '--flow-idle-ms') args.flowIdleMs = Number(next());
    else if (arg === '--udp-bind-port') args.udpBindPort = Number(next());
    else if (arg === '--http-port') args.httpPort = Number(next());
    else if (arg === '--http-host') args.httpHost = next();
    else if (arg === '--dump') args.dump = path.resolve(next());
    else if (arg === '--region') args.region = next();
    else if (arg === '--verbose' || arg === '-v') args.verbose = true;
    else if (arg === '--no-decoder') args.decoder = false;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (args.help) { console.log(HELP); return; }
  if (args.config !== CONFIG_PATH) Object.assign(args, { token: args.token || loadConfig(args.config).token });
  if (!args.token) throw new Error('缺少 token（client-config.json 或 --token）');
  if (args.tlsCert || args.tlsKey) {
    if (!args.tlsCert || !args.tlsKey) throw new Error('--tls-cert 与 --tls-key 必须同时提供');
  }
  const relay = createRelay(args);
  try {
    await relay.start();
  } catch (error) {
    console.error(`错误: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const shutdown = () => relay.stop();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`错误: ${error.message}`);
    process.exitCode = 1;
  });
}
