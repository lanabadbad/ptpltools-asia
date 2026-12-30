#!/usr/bin/env node
// Local process-scoped proxy (no TUN, no IP-prefix routing).
//
// WinDivert's network layer cannot evaluate processId, so this program asks
// Windows for the UDP sockets owned by the game process and builds a
// WinDivert filter from those source ports (plus the game server port).
// The original outbound packets are dropped locally; the remote relay owns
// the game-server session and the replies are injected back as inbound IP
// packets through WinDivert.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import tls from 'node:tls';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseIpPacket, buildIpPacket } from '../shared/ip-udp.js';

const execFileAsync = promisify(execFile);
const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HELPER = path.resolve(HEREDIR, 'helpers', 'windivert', 'windivert-pipe.exe');

const HELP = `
本机进程级代理（按 PetitPlanet 的 UDP 套接字拦截，不按 IP 前缀路由）

用法:
  node client/local-proxy.js --server <远端IP或域名> --token <token> ^
    --process PetitPlanet ^
    --tls-ca server.cer --tls-server-name pp-relay

参数:
  --server <host>        远端 relay 地址（必填）
  --port <port>          远端 relay 端口，默认 9443
  --token <token>        与 relay 相同的鉴权 token；也可用 PP_TUNNEL_TOKEN
  --process <name>       进程名，可重复；默认 PetitPlanet
  --region <id>          游戏区服：america | europe | asia | tw-hk-mo | china（china 从流量推导 K0）
  --process-id <pid>     直接指定进程 PID（测试/特殊场景），可重复
  --game-port <port>     额外常驻的 UDP 目的端口，可重复；会与 --bootstrap-port 合并
  --bootstrap-port <port> 常驻的目的端口守卫，默认 5341；可重复
  --no-bootstrap         不使用目的端口守卫（新场景/新 socket 首包可能抢跑）
  --udp-port <port>      手动指定要拦截的本地 UDP 源端口，可重复（调试用）
  --refresh-ms <ms>      重新查询进程 UDP 套接字的间隔，默认 750
  --remote-status-ms <ms> 向远端查询 gameFrames/KCP 状态的间隔，默认 5000；0 关闭
  --helper <exe>         WinDivert helper，默认 client/helpers/windivert/windivert-pipe.exe
  --plain                明文 TCP（仅本机/SSH 隧道测试；公网必须用 TLS）
  --tls-ca <file>        远端 TLS 证书
  --tls-server-name <n>  校验证书的名称
  --tls-insecure         跳过证书校验（仅临时测试）
  -h, --help

说明:
  * 需要管理员权限（WinDivert 驱动和抓包）。
  * WinDivert 网络层不支持 processId 条件；这里同时使用目的端口守卫
    和游戏进程当前拥有的 UDP 本地端口构造过滤器。它不依赖游戏服务器 IP。
  * 必须在启动游戏/登录之前启动本代理；已建立的游戏连接需要重启游戏。
  * WinDivert 网络层不能按 processId 过滤；默认保留目的端口（5341）作为
    常驻守卫，并叠加游戏进程的 UDP 源端口。游戏换场景/重连时会创建新的
    UDP socket，仅靠轮询进程源端口会漏掉首包，因此目的端口守卫不能撤掉。
  * 当前只拦截 UDP；TCP 登录流量仍走本机直连。
`.trim();

function parsePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label} 必须是有效端口`);
  return port;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function loadCa(file) {
  if (!file) return undefined;
  const raw = fs.readFileSync(file);
  try {
    return new X509Certificate(raw).toString();
  } catch {
    return raw.toString('utf8');
  }
}

function connectTunnel(args, { onS2C = null, onStatus = null, onClose = null } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: args.server, port: args.port };
    if (!args.plain) {
      options.ca = loadCa(args.tlsCa);
      const serverName = args.tlsServerName || (net.isIP(args.server) ? undefined : args.server);
      if (serverName) options.servername = serverName;
      options.rejectUnauthorized = !args.tlsInsecure;
    }
    const socket = args.plain ? net.connect(options) : tls.connect(options);
    let buffer = '';
    let ready = false;
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      reject(error);
    };
    const timer = setTimeout(() => {
      if (!ready) {
        finish(new Error('连接远端 relay 超时'));
        socket.destroy();
      }
    }, 15000);
    socket.once(args.plain ? 'connect' : 'secureConnect', () => {
      socket.write(`${JSON.stringify({ type: 'hello', token: args.token })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (!ready) {
          if (message?.type === 'welcome') {
            ready = true;
            clearTimeout(timer);
            resolve({
              socket,
              send: (payload) => {
                if (socket.destroyed) throw new Error('远端 tunnel 已断开');
                socket.write(`${JSON.stringify(payload)}\n`);
              },
            });
          } else if (message?.type === 'error') {
            clearTimeout(timer);
            finish(new Error(`远端拒绝 tunnel: ${message.message || 'unknown'}`));
            socket.destroy();
          }
          continue;
        }
        if (message?.type === 's2c') {
          try { onS2C?.(message); } catch (error) {
            process.stderr.write(`[proxy] 处理远端包失败: ${error.message}\n`);
          }
        } else if (message?.type === 'status') {
          try { onStatus?.(message); } catch (error) {
            process.stderr.write(`[proxy] 处理远端状态失败: ${error.message}\n`);
          }
        } else if (message?.type === 'error') {
          process.stderr.write(`[proxy] relay error: ${message.message || 'unknown'}\n`);
        }
      }
    });
    socket.on('error', (error) => {
      if (!ready) {
        clearTimeout(timer);
        finish(new Error(`tunnel 连接失败: ${error.message}`));
      } else {
        process.stderr.write(`[proxy] tunnel error: ${error.message}\n`);
      }
    });
    socket.on('close', () => {
      if (!ready) {
        clearTimeout(timer);
        finish(new Error('远端 tunnel 在认证前关闭'));
      } else {
        process.stderr.write('[proxy] 远端 tunnel 已关闭\n');
        try { onClose?.(); } catch { /* ignore */ }
      }
    });
  });
}

function encodeHelperFrame(packet, ifIdx, subIfIdx) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(packet.length, 0);
  header.writeUInt32LE(ifIdx, 4);
  header.writeUInt32LE(subIfIdx, 8);
  return Buffer.concat([header, packet]);
}

function spawnHelper(helper, filter) {
  const child = spawn(helper, ['--filter', filter, '--parent-pid', String(process.pid)], {
    cwd: path.dirname(helper),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let settled = false;
  let stderrTail = '';
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const fail = (error) => {
    if (settled) return;
    settled = true;
    rejectReady(error);
  };
  const errReader = readline.createInterface({ input: child.stderr });
  errReader.on('line', (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-3000);
    process.stderr.write(`[proxy] ${line}\n`);
    if (!settled && /^\[windivert\] ready filter=/.test(line)) {
      settled = true;
      resolveReady(child);
    }
  });
  child.once('error', (error) => fail(new Error(`无法启动 WinDivert helper: ${error.message}`)));
  child.once('exit', (code, signal) => {
    if (!settled) {
      fail(new Error(`WinDivert helper 在就绪前退出 code=${code}${signal ? ` signal=${signal}` : ''}${stderrTail ? ` ${stderrTail.trim()}` : ''}`));
    }
  });
  return { child, ready, errReader, rejectReady: fail };
}

async function queryProcessUdp({ processNames, processIds }) {
  const idsLiteral = processIds.length
    ? `@(${processIds.join(',')})`
    : '@()';
  const namesLiteral = processNames.length ? processNames.map(psQuote).join(',') : "''";
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$ids = ${idsLiteral}
if ($ids.Count -eq 0) {
  $ids = @(Get-Process -Name ${namesLiteral} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
}
$ports = @()
if ($ids.Count -gt 0) {
  $ports = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue |
    Where-Object { $ids -contains $_.OwningProcess } |
    Select-Object -ExpandProperty LocalPort)
}
[pscustomobject]@{ pids = @($ids); ports = @($ports | Sort-Object -Unique) } | ConvertTo-Json -Compress
`;
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 });
    const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) return { pids: [], ports: [] };
    const result = JSON.parse(line);
    return {
      pids: Array.isArray(result.pids) ? result.pids : (result.pids ? [result.pids] : []),
      ports: Array.isArray(result.ports) ? result.ports : (result.ports ? [result.ports] : []),
    };
  } catch (error) {
    throw new Error(`查询游戏进程 UDP 套接字失败: ${error.stderr?.toString().trim() || error.message}`);
  }
}

// 与 server/src/relay.js 的 UDP_BIND_PORT_DEFAULT 对应：本机 relay 用这个区间
// 的端口把包发给游戏服务器。WinDivert 过滤器按“目的端口 5341”守卫时会把
// relay 自己的包也抓下来，形成 c2s 自循环（客户端 -> relay -> UDP -> 又被代理
// 抓回来 -> c2s ...），所以要在过滤时把 relay 的源端口排除。
const RESERVED_SRC_PORT_FROM = 40000;
const RESERVED_SRC_PORT_TO = 40099;

function makeFilter(processPorts, destinationPorts) {
  const clauses = [];
  if (destinationPorts.length) {
    const dst = destinationPorts.map((port) => `udp.DstPort == ${port}`).join(' or ');
    clauses.push(`(${dst})`);
  }
  if (processPorts.length) {
    const src = processPorts.map((port) => `udp.SrcPort == ${port}`).join(' or ');
    clauses.push(`(${src})`);
  }
  if (!clauses.length) return '';
  const exclude = `(udp.SrcPort < ${RESERVED_SRC_PORT_FROM} or udp.SrcPort > ${RESERVED_SRC_PORT_TO})`;
  return `outbound and udp and ${exclude} and (${clauses.join(' or ')})`;
}

async function main() {
  const args = {
    server: null, port: 9443, token: process.env.PP_TUNNEL_TOKEN || null,
    processNames: ['PetitPlanet'], processIds: [], gamePorts: [], bootstrapPorts: [], noBootstrap: false, udpPorts: [],
    region: null, refreshMs: 750, remoteStatusMs: 5000, helper: DEFAULT_HELPER,
    plain: false, tlsCa: null, tlsServerName: null, tlsInsecure: false,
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
    if (arg === '--server') args.server = next();
    else if (arg === '--port') args.port = parsePort(next(), '--port');
    else if (arg === '--token') args.token = next();
    else if (arg === '--process') args.processNames.push(next().replace(/\.exe$/i, ''));
    else if (arg === '--region') args.region = next();
    else if (arg === '--process-id') args.processIds.push(Number(next()));
    else if (arg === '--game-port') args.gamePorts.push(parsePort(next(), '--game-port'));
    else if (arg === '--bootstrap-port') args.bootstrapPorts.push(parsePort(next(), '--bootstrap-port'));
    else if (arg === '--no-bootstrap') { args.bootstrapPorts = []; args.noBootstrap = true; }
    else if (arg === '--udp-port') args.udpPorts.push(parsePort(next(), '--udp-port'));
    else if (arg === '--refresh-ms') args.refreshMs = Number(next());
    else if (arg === '--remote-status-ms') args.remoteStatusMs = Number(next());
    else if (arg === '--helper') args.helper = path.resolve(next());
    else if (arg === '--plain') args.plain = true;
    else if (arg === '--tls-ca') args.tlsCa = next();
    else if (arg === '--tls-server-name') args.tlsServerName = next();
    else if (arg === '--tls-insecure') args.tlsInsecure = true;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (!args.server) throw new Error('必须提供 --server');
  if (!args.token) throw new Error('必须提供 --token 或 PP_TUNNEL_TOKEN');
  if (!fs.existsSync(args.helper)) throw new Error(`找不到 WinDivert helper: ${args.helper}`);
  if (!Number.isFinite(args.refreshMs) || args.refreshMs < 100) throw new Error('--refresh-ms 必须 >= 100');
  if (!Number.isFinite(args.remoteStatusMs) || args.remoteStatusMs < 0) throw new Error('--remote-status-ms 必须 >= 0');
  if (args.processNames.some((name) => !/^[A-Za-z0-9_.-]+$/.test(name))) {
    throw new Error('--process 只允许字母、数字、下划线、点和短横线');
  }
  if (args.processIds.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new Error('--process-id 必须是正整数');
  }
  let regionProfile = null;
  if (args.region) {
    try {
      const data = JSON.parse(fs.readFileSync(path.resolve(HEREDIR, '..', 'server', 'data', 'regions.json'), 'utf8'));
      const raw = String(args.region).trim().toLowerCase();
      regionProfile = (data.regions || []).find((r) => r && (
        String(r.id).toLowerCase() === raw
        || (raw === 'na' && r.id === 'america')
        || (raw === 'eu' && r.id === 'europe')
        || (raw === 'tw/hk/mo' && r.id === 'tw-hk-mo')
      )) || null;
      if (regionProfile) args.region = regionProfile.id;
    } catch { /* fall through to error below */ }
    if (!regionProfile) throw new Error(`未知 region: ${args.region}`);
  }
  if (!args.noBootstrap && !args.bootstrapPorts.length) {
    args.bootstrapPorts = [regionProfile && Number.isFinite(Number(regionProfile.gamePort))
      ? Number(regionProfile.gamePort) : 5341];
  }
  args.processNames = [...new Set(args.processNames)];
  args.processIds = [...new Set(args.processIds)];
  args.gamePorts = [...new Set(args.gamePorts)];
  args.bootstrapPorts = [...new Set(args.bootstrapPorts)];
  args.udpPorts = [...new Set(args.udpPorts)];

  if (regionProfile) {
    console.log(`[proxy] region=${regionProfile.label} (${regionProfile.id}) port=${regionProfile.gamePort}`);
  }
  let tunnel = null;
  let keyPollAt = 0;
  let lastKeySig = '';

  // The game XORs every logical message with a 4096-byte table it generates
  // randomly at each launch (GameAssembly+0x53155e8 -> byte[]).  The client
  // runs elevated, so it can read that table straight from the game process
  // and hand it to the relay for packet decoding.
  const pumpGameKey = async () => {
    // Manual key lock (Import-Key / web key import): never push live keys.
    try {
      const mf = path.resolve(HEREDIR, '..', 'server', 'key-mode.json');
      if (fs.existsSync(mf) && JSON.parse(fs.readFileSync(mf, 'utf8')).manual === true) return;
    } catch { /* ignore */ }
    // Regions without keyRvas (e.g. china) run under process protection that
    // blocks ReadProcessMemory; the relay derives K0 from cmd 102 traffic.
    if (regionProfile && !(regionProfile.keyRvas && regionProfile.keyRvas.key1)) return;
    if (closed || Date.now() - keyPollAt < 2000) return;
    keyPollAt = Date.now();
    try {
      const script = path.join(HEREDIR, 'helpers', 'read-key.ps1');
      const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
      const procName = args.processNames[0] || 'PetitPlanet';
      psArgs.push('-ProcessName', procName);
      const rvas = regionProfile && regionProfile.keyRvas;
      if (rvas && rvas.key1) psArgs.push('-Key1Rva', String(rvas.key1));
      if (rvas && rvas.key2) psArgs.push('-Key2Rva', String(rvas.key2));
      if (rvas && rvas.flag) psArgs.push('-FlagRva', String(rvas.flag));
      const { stdout } = await execFileAsync('powershell', psArgs, { windowsHide: true, timeout: 15000 });
      const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return;
      const info = JSON.parse(line);
      if (!info.key1) return;
      const sig = `${info.pid}:${info.flag}:${info.key1.length}:${info.key1.slice(0, 24)}`;
      if (sig === lastKeySig) return;
      if (!tunnel) return;
      lastKeySig = sig;
      tunnel.send({ type: 'key', key: info.key1, key2: info.key2 || '', flag: info.flag });
      console.log(`[proxy] 已发送 XOR 密钥表 (pid=${info.pid} flag=${info.flag} ${Buffer.from(info.key1, 'base64').length}B)`);
    } catch {
      /* game not running yet, or helper failed: retry on next poll */
    }
  };
  let helper = null;
  let helperReady = false;
  let helperFilter = '';
  let helperIsBootstrap = false;
  let helperPacketCount = 0;
  let helperGeneration = 0;
  let helperErrReader = null;
  let currentPortsKey = '';
  let statusTimer = null;
  let closed = false;
  const destinationPorts = [...new Set([...args.bootstrapPorts, ...args.gamePorts])];
  const bootstrapFilter = makeFilter([], destinationPorts);
  let flowMeta = new Map();
  const portQuery = { pids: [], ports: [] };

  const stopHelper = () => {
    helperGeneration += 1;
    helperReady = false;
    helperFilter = '';
    helperIsBootstrap = false;
    helperPacketCount = 0;
    currentPortsKey = '';
    try { helperErrReader?.close(); } catch { /* ignore */ }
    try { helper?.stdin?.end(); } catch { /* ignore */ }
    try { helper?.kill(); } catch { /* ignore */ }
    helper = null;
    helperErrReader = null;
  };

  const cleanup = (exitCode = 0) => {
    if (closed) return;
    closed = true;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    stopHelper();
    try { tunnel?.socket?.destroy(); } catch { /* ignore */ }
    process.exit(exitCode);
  };

  let reconnecting = false;
  let onS2CHandler = null;
  let onStatusHandler = null;
  const scheduleReconnect = () => {
    if (closed || reconnecting) return;
    reconnecting = true;
    tunnel = null;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    process.stderr.write('[proxy] relay 已断开，1s 后重连...' + '\n');
    const tryConnect = async () => {
      if (closed) return;
      try {
        lastKeySig = '';
        tunnel = await connectTunnel(args, {
          onS2C: (m) => onS2CHandler?.(m),
          onStatus: (m) => onStatusHandler?.(m),
          onClose: onTunnelClosed,
        });
        reconnecting = false;
        console.log(`[proxy] tunnel 已重连 ${args.server}:${args.port}`);
        if (args.remoteStatusMs > 0) {
          const askStatus = () => {
            if (closed || !tunnel) return;
            try { tunnel.send({ type: 'status' }); } catch { /* ignore */ }
            statusTimer = setTimeout(askStatus, args.remoteStatusMs);
          };
          askStatus();
        }
      } catch (error) {
        process.stderr.write('[proxy] 重连失败: ' + (error && error.message ? error.message : String(error)) + '\n');
        if (!closed) setTimeout(tryConnect, 1000);
      }
    };
    setTimeout(tryConnect, 300);
  };
  const onTunnelClosed = () => {
    if (!closed) scheduleReconnect();
  };

  const handleOutbound = (packet, ifIdx, subIfIdx) => {
    const parsed = parseIpPacket(packet);
    if (!parsed || parsed.dport < 1) return;
    helperPacketCount += 1;
    if (helperPacketCount <= 3) {
      console.log(`[proxy] 捕获 UDP ${parsed.src}:${parsed.sport} -> ${parsed.dst}:${parsed.dport} (${parsed.payload.length}B)`);
    }
    const key = `${parsed.src}|${parsed.sport}|${parsed.dst}|${parsed.dport}`;
    flowMeta.set(key, { ifIdx, subIfIdx, at: Date.now() });
    if (flowMeta.size > 4096) {
      const cutoff = Date.now() - 300000;
      for (const [flowKey, meta] of flowMeta) {
        if (meta.at < cutoff) flowMeta.delete(flowKey);
      }
    }
    try {
      if (!tunnel) return;
      tunnel.send({
        type: 'c2s',
        src: parsed.src,
        sport: parsed.sport,
        dst: parsed.dst,
        dport: parsed.dport,
        data: parsed.payload.toString('base64'),
      });
    } catch (error) {
      process.stderr.write(`[proxy] 转发失败: ${error.message}\n`);
    }
  };

  const startHelper = async (filter) => {
    const generation = ++helperGeneration;
    helperFilter = filter;
    helperIsBootstrap = filter === bootstrapFilter;
    helperPacketCount = 0;
    const started = spawnHelper(args.helper, filter);
    helper = started.child;
    helperErrReader = started.errReader;
    helper.once('exit', () => {
      if (closed || generation !== helperGeneration) return;
      if (helperReady) {
        process.stderr.write('[proxy] WinDivert helper 退出\n');
        helperReady = false;
        helper = null;
        helperErrReader = null;
        helperFilter = '';
        helperIsBootstrap = false;
        helperPacketCount = 0;
      }
    });
    const child = helper;
    let pending = Buffer.alloc(0);
    const frameDecoder = (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      while (pending.length >= 12) {
        const length = pending.readUInt32LE(0);
        if (length === 0) {
          pending = pending.subarray(12);
          continue;
        }
        if (length > 65535) throw new Error(`WinDivert frame too large: ${length}`);
        if (pending.length < 12 + length) break;
        const ifIdx = pending.readUInt32LE(4);
        const subIfIdx = pending.readUInt32LE(8);
        const packet = Buffer.from(pending.subarray(12, 12 + length));
        pending = pending.subarray(12 + length);
        if (generation !== helperGeneration || closed) continue;
        handleOutbound(packet, ifIdx, subIfIdx);
      }
    };
    child.stdout.on('data', (chunk) => {
      try { frameDecoder(chunk); } catch (error) {
        process.stderr.write(`[proxy] 读取 WinDivert 失败: ${error.message}\n`);
        stopHelper();
        exitWithFailure(error);
      }
    });
    await Promise.race([
      started.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待 WinDivert helper 就绪超时')), 15000)),
    ]);
    if (closed || generation !== helperGeneration) return;
    helperReady = true;
    console.log(`[proxy] 已启用 WinDivert: ${filter}`);
  };

  let exitFailure = null;
  function exitWithFailure(error) {
    if (exitFailure) return;
    exitFailure = error;
    cleanup(1);
  }

  const poll = async () => {
    if (closed) return;
    pumpGameKey();
    try {
      let ports;
      if (args.udpPorts.length) {
        ports = args.udpPorts;
      } else {
        const found = await queryProcessUdp({
          processNames: args.processNames,
          processIds: args.processIds,
        });
        portQuery.pids = found.pids;
        portQuery.ports = found.ports;
        ports = found.ports.filter((port) => Number.isInteger(Number(port))).map(Number);
      }
      ports = [...new Set(ports)].sort((a, b) => a - b);
      if (!ports.length) {
        if (bootstrapFilter) {
          if (helperReady && helperFilter === bootstrapFilter) return;
          if (helper) stopHelper();
          console.log(`[proxy] 等待游戏进程，启用目的端口守卫 ${bootstrapFilter}`);
          await startHelper(bootstrapFilter);
        } else if (helper) {
          stopHelper();
        }
        return;
      }
      // 保留引导过滤器直到它至少捕获一个包，避免游戏刚创建 UDP 套接字
      // 就发送的首包在切换到进程端口之前漏走。
      if (helperIsBootstrap && helperPacketCount === 0) return;
      const filter = makeFilter(ports, destinationPorts);
      if (filter === helperFilter && helperReady) return;
      if (helper) stopHelper();
      console.log(`[proxy] 发现进程 UDP 端口 ${ports.join(',')}，切换到 WinDivert: ${filter}`);
      await startHelper(filter);
    } catch (error) {
      process.stderr.write(`[proxy] 轮询失败: ${error.message}\n`);
    }
  };

  let pollTimer = null;
  try {
    const handleIncoming = (message) => {
      if (!helper || !helperReady) return;
      try {
        const payload = Buffer.from(message.data || '', 'base64');
        if (!payload.length || !message.src || !message.dst) return;
        const key = `${message.dst}|${message.dport}|${message.src}|${message.sport}`;
        const meta = flowMeta.get(key);
        if (!meta) {
          process.stderr.write(`[proxy] 未找到流 ${key} 的接口信息，丢弃回包\n`);
          return;
        }
        const packet = buildIpPacket({
          src: message.src, dst: message.dst, sport: message.sport, dport: message.dport, payload,
        });
        helper.stdin.write(encodeHelperFrame(packet, meta.ifIdx, meta.subIfIdx));
      } catch (error) {
        process.stderr.write(`[proxy] 回注失败: ${error.message}\n`);
      }
    };
    const handleStatus = (message) => {
      const unhandled = message.unhandledCommands || {};
      const unhandledText = Object.entries(unhandled)
        .sort((a, b) => b[1] - a[1]).slice(0, 8)
        .map(([cmd, count]) => `${cmd}:${count}`).join(',');
      const commands = message.commands || {};
      console.log(`[remote] gameFrames=${message.gameFrames ?? '?'} kcpPackets=${message.kcpPackets ?? '?'} kcpMessages=${message.kcpMessages ?? '?'} pending=${message.kcpPending ?? '?'} resyncs=${message.kcpResyncs ?? '?'} ackSkips=${message.kcpAckSkips ?? '?'} flows=${message.flows ?? '?'} phase2=${message.phase2Ready === true ? 'yes' : 'no'} scene=${message.sceneId ?? 'null'} cmd5001=${commands['5001'] ?? 0} cmd5010=${commands['5010'] ?? 0} decodeErr=${message.decodeErrors ?? '?'} creatures=${message.creatures ?? '?'} resets=${message.sceneResets ?? '?'} opaque=${message.opaqueSync ?? '?'} stamina=${message.staminaPoints ?? '?'}/${message.staminaLimit ?? '?'}(${message.staminaSource ?? '?'})${unhandledText ? ` unhandled=${unhandledText}` : ''}`);
    };
    onS2CHandler = handleIncoming;
    onStatusHandler = handleStatus;
    lastKeySig = '';
    tunnel = await connectTunnel(args, {
      onS2C: handleIncoming,
      onStatus: handleStatus,
      onClose: onTunnelClosed,
    });
    console.log(`[proxy] tunnel 已连接 ${args.server}:${args.port}，按进程拦截 UDP`);
    if (args.remoteStatusMs > 0) {
      const askStatus = () => {
        if (closed) return;
        try { tunnel.send({ type: 'status' }); } catch { /* ignore */ }
        statusTimer = setTimeout(askStatus, args.remoteStatusMs);
      };
      askStatus();
    }
    const loop = async () => {
      await poll();
      if (!closed) pollTimer = setTimeout(loop, args.refreshMs);
    };
    await loop();
  } catch (error) {
    console.error(`错误: ${error.message}`);
    cleanup(1);
  }

  process.on('SIGINT', () => cleanup(0));
  process.on('SIGTERM', () => cleanup(0));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`错误: ${error.message}`);
    process.exitCode = 1;
  });
}
