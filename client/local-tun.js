#!/usr/bin/env node
// Local half of the local-TUN deployment.
//
//   game client -> Wintun adapter -> this process -> TLS/TCP tunnel -> remote relay
//
// No Npcap is involved. Only configured destination prefixes are routed into
// the adapter, so ordinary internet traffic keeps using the normal route.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import tls from 'node:tls';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseIpPacket, buildIpPacket, ipInCidr } from '../shared/ip-udp.js';

const execFileAsync = promisify(execFile);
const HEREDIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HELPER = path.resolve(HEREDIR, 'helpers', 'wintun', 'wintun-pipe.exe');

const HELP = `
本机 TUN 转发器（本地只转发，解包/发包都在远端）

用法:
  node client/local-tun.js --server <远端IP或域名> --token <token> ^
    --route 139.196.19.12/32 --route 2408:4002:1630:2500::/56 ^
    --tls-ca server.cer --tls-server-name pp-relay

参数:
  --server <host>          远端 relay 地址（必填）
  --port <port>            远端 relay 端口，默认 9443
  --token <token>          与 relay 相同的鉴权 token；也可用 PP_TUNNEL_TOKEN
  --route <cidr>           要路由到 TUN 的目标前缀，可重复；如 /32 或 /64
  --route-file <file>      每行一个 CIDR 的路由文件
  --plain                  使用明文 TCP（仅本机/SSH 隧道测试；公网必须用 TLS）
  --tls-ca <file>          远端 TLS 证书（自签名时作为 CA）
  --tls-server-name <name> 校验证书用的名字；默认等于 --server
  --tls-insecure           跳过证书校验（仅临时测试）
  --tun-name <name>        TUN 适配器名，默认 PP-Radar
  --helper <exe>           Wintun helper，默认 client/helpers/wintun/wintun-pipe.exe
  --ipv4-address <addr>    TUN 的 IPv4 地址，默认 10.77.77.1
  --ipv6-address <addr>    TUN 的 IPv6 地址，默认 fd77:77:77::1
  -h, --help

注意:
  * 需要在“以管理员身份运行”的 PowerShell 中启动（创建 TUN 和写路由需要权限）。
  * 只有 --route 指定的目标会走 TUN；游戏登录/其他流量默认仍走本机网络。
  * 远端必须能从本机通过 --server 访问，且远端不能把去往游戏服务器的流量再送回本机。
`.trim();

function parsePort(value, label, allowZero = false) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
    throw new Error(`${label} 必须是有效端口`);
  }
  return port;
}

function parseCidr(value) {
  const text = String(value || '').trim();
  const slash = text.lastIndexOf('/');
  if (slash <= 0) throw new Error(`无效路由: ${value}`);
  const address = text.slice(0, slash);
  const prefix = Number(text.slice(slash + 1));
  const version = net.isIP(address);
  if (version !== 4 && version !== 6) throw new Error(`无效路由地址: ${value}`);
  const max = version === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) throw new Error(`无效路由前缀: ${value}`);
  return {
    family: version === 4 ? 'IPv4' : 'IPv6',
    address,
    prefix,
    text: `${address}/${prefix}`,
    nextHop: version === 4 ? '0.0.0.0' : '::',
  };
}

function readRouteFile(file) {
  if (!file) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map(parseCidr);
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function runPowerShell(script) {
  try {
    const { stdout, stderr } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
    if (stderr?.trim()) process.stderr.write(`${stderr.trim()}\n`);
    return stdout.trim();
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    throw new Error(`PowerShell 配置失败: ${detail}`);
  }
}

async function configureAddresses({ name, ipv4Address, ipv6Address }) {
  const script = `
$ErrorActionPreference = 'Stop'
$name = ${psQuote(name)}
$adapter = Get-NetAdapter -Name $name -ErrorAction Stop
$idx = $adapter.ifIndex
$v4 = Get-NetIPAddress -InterfaceIndex $idx -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -eq ${psQuote(ipv4Address)} }
if (-not $v4) {
  New-NetIPAddress -InterfaceIndex $idx -IPAddress ${psQuote(ipv4Address)} -PrefixLength 30 -AddressFamily IPv4 -ErrorAction Stop | Out-Null
}
$v6 = Get-NetIPAddress -InterfaceIndex $idx -AddressFamily IPv6 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -eq ${psQuote(ipv6Address)} }
if (-not $v6) {
  New-NetIPAddress -InterfaceIndex $idx -IPAddress ${psQuote(ipv6Address)} -PrefixLength 64 -AddressFamily IPv6 -ErrorAction Stop | Out-Null
}
$idx
`;
  const output = await runPowerShell(script);
  const index = Number(output.split(/\r?\n/).filter(Boolean).pop());
  if (!Number.isInteger(index)) throw new Error(`无法取得 TUN 接口索引: ${output}`);
  return index;
}

async function configureRoutes({ name, routes }) {
  if (!routes.length) return;
  const lines = routes.map((route) => {
    const flag = route.family === 'IPv4' ? '0.0.0.0' : '::';
    return `if (-not (Get-NetRoute -DestinationPrefix ${psQuote(route.text)} -InterfaceIndex $idx -ErrorAction SilentlyContinue)) {
  New-NetRoute -DestinationPrefix ${psQuote(route.text)} -InterfaceIndex $idx -NextHop ${psQuote(flag)} -RouteMetric 1 -ErrorAction Stop | Out-Null
}`;
  }).join('\n');
  const script = `
$ErrorActionPreference = 'Stop'
$name = ${psQuote(name)}
$idx = (Get-NetAdapter -Name $name -ErrorAction Stop).ifIndex
${lines}
Write-Output $idx
`;
  await runPowerShell(script);
}

async function removeRoutes({ name, routes }) {
  if (!routes.length) return;
  const lines = routes.map((route) => {
    const flag = route.family === 'IPv4' ? '0.0.0.0' : '::';
    return `Remove-NetRoute -DestinationPrefix ${psQuote(route.text)} -InterfaceIndex $idx -Confirm:$false -ErrorAction SilentlyContinue | Out-Null`;
  }).join('\n');
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$name = ${psQuote(name)}
$adapter = Get-NetAdapter -Name $name -ErrorAction SilentlyContinue
if ($adapter) {
  $idx = $adapter.ifIndex
${lines}
}
`;
  try { await runPowerShell(script); } catch { /* best effort during shutdown */ }
}

function encodeFrame(packet) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(packet.length, 0);
  return Buffer.concat([header, packet]);
}

function createFrameDecoder(onPacket) {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    while (pending.length >= 4) {
      const length = pending.readUInt32LE(0);
      if (length === 0) {
        pending = pending.subarray(4);
        continue;
      }
      if (length > 65535) {
        throw new Error(`TUN helper frame too large: ${length}`);
      }
      if (pending.length < 4 + length) break;
      const packet = Buffer.from(pending.subarray(4, 4 + length));
      pending = pending.subarray(4 + length);
      onPacket(packet);
    }
  };
}

function spawnHelper(helper, name) {
  const child = spawn(helper, ['--name', name, '--parent-pid', String(process.pid)], {
    cwd: path.dirname(helper),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let resolveReady;
  let rejectReady;
  let settled = false;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const fail = (error) => {
    if (settled) return;
    settled = true;
    rejectReady(error);
  };
  let stderrTail = '';
  const errReader = readline.createInterface({ input: child.stderr });
  errReader.on('line', (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-3000);
    process.stderr.write(`[tun] ${line}\n`);
    if (!settled && /^\[wintun\] ready adapter=/.test(line)) {
      settled = true;
      resolveReady(child);
    }
  });
  child.once('error', (error) => fail(new Error(`无法启动 Wintun helper: ${error.message}`)));
  child.once('exit', (code, signal) => {
    if (!settled) {
      fail(new Error(`Wintun helper 在就绪前退出 code=${code}${signal ? ` signal=${signal}` : ''}${stderrTail ? ` ${stderrTail.trim()}` : ''}`));
    }
  });
  return { child, ready, errReader };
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

function connectTunnel(args, { onS2C = null, onClose = null } = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      host: args.server,
      port: args.port,
    };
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
            finish(new Error(`远端拒绝 tunnel: ${message.message || 'unknown error'}`));
            socket.destroy();
          }
          continue;
        }
        if (message?.type === 's2c') {
          try { onS2C?.(message); } catch (error) {
            process.stderr.write(`[tun] 处理远端包失败: ${error.message}\n`);
          }
        } else if (message?.type === 'error') {
          process.stderr.write(`[tun] relay error: ${message.message || 'unknown'}\n`);
        }
      }
    });
    socket.on('error', (error) => {
      if (!ready) {
        clearTimeout(timer);
        finish(new Error(`tunnel 连接失败: ${error.message}`));
      } else {
        process.stderr.write(`[tun] tunnel error: ${error.message}\n`);
      }
    });
    socket.on('close', () => {
      if (!ready) {
        clearTimeout(timer);
        finish(new Error('远端 tunnel 在认证前关闭'));
      } else {
        process.stderr.write('[tun] 远端 tunnel 已关闭\n');
        try { onClose?.(); } catch { /* ignore */ }
      }
    });
  });
}

async function main() {
  const args = {
    server: null, port: 9443, token: process.env.PP_TUNNEL_TOKEN || null, routes: [],
    plain: false, tlsCa: null, tlsServerName: null, tlsInsecure: false,
    tunName: 'PP-Radar', helper: DEFAULT_HELPER, ipv4Address: '10.77.77.1', ipv6Address: 'fd77:77:77::1',
    routeFile: null, help: false,
  };
  const argv = process.argv.slice(2);
  const routeValues = [];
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
    else if (arg === '--route') routeValues.push(next());
    else if (arg === '--route-file') args.routeFile = next();
    else if (arg === '--plain') args.plain = true;
    else if (arg === '--tls-ca') args.tlsCa = next();
    else if (arg === '--tls-server-name') args.tlsServerName = next();
    else if (arg === '--tls-insecure') args.tlsInsecure = true;
    else if (arg === '--tun-name') args.tunName = next();
    else if (arg === '--helper') args.helper = path.resolve(next());
    else if (arg === '--ipv4-address') args.ipv4Address = next();
    else if (arg === '--ipv6-address') args.ipv6Address = next();
    else if (arg === '-h' || arg === '--help') args.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (!args.server) throw new Error('必须提供 --server');
  if (!args.token) throw new Error('必须提供 --token 或 PP_TUNNEL_TOKEN');
  if (!fs.existsSync(args.helper)) throw new Error(`找不到 Wintun helper: ${args.helper}`);
  if (net.isIP(args.ipv4Address) !== 4) throw new Error('--ipv4-address 必须是 IPv4 地址');
  if (net.isIP(args.ipv6Address) !== 6) throw new Error('--ipv6-address 必须是 IPv6 地址');
  const routes = [...routeValues.map(parseCidr), ...readRouteFile(args.routeFile)];
  if (!routes.length) throw new Error('至少需要一个 --route 或 --route-file');
  const deduped = [...new Map(routes.map((route) => [route.text, route])).values()];

  let child = null;
  let childErrReader = null;
  let tunnel = null;
  let childReady = false;
  let active = false;
  let shuttingDown = false;
  let routesInstalled = false;

  const cleanup = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    active = false;
    if (routesInstalled) {
      routesInstalled = false;
      await removeRoutes({ name: args.tunName, routes: deduped }).catch(() => {});
    }
    try { tunnel?.socket?.destroy(); } catch { /* ignore */ }
    try { child?.stdin?.end(); } catch { /* ignore */ }
    try { child?.kill(); } catch { /* ignore */ }
    try { childErrReader?.close(); } catch { /* ignore */ }
    process.exit(exitCode);
  };

  try {
    const helper = spawnHelper(args.helper, args.tunName);
    child = helper.child;
    childErrReader = helper.errReader;
    child.once('exit', () => {
      childReady = false;
      if (!shuttingDown) {
        process.stderr.write('[tun] Wintun helper 退出\n');
        cleanup(1);
      }
    });
    const decoder = createFrameDecoder((packet) => {
      if (!active || !tunnel || !tunnel.socket || tunnel.socket.destroyed) return;
      const parsed = parseIpPacket(packet);
      if (!parsed) return;
      // Windows sends LLMNR/mDNS/SSDP/NetBIOS broadcasts and multicast to
      // every interface, including a new TUN. Only configured destinations
      // may cross the tunnel.
      if (!deduped.some((route) => ipInCidr(parsed.dst, route.text))) return;
      try {
        tunnel.send({
          type: 'c2s',
          src: parsed.src,
          sport: parsed.sport,
          dst: parsed.dst,
          dport: parsed.dport,
          data: parsed.payload.toString('base64'),
        });
      } catch (error) {
        process.stderr.write(`[tun] 转发失败: ${error.message}\n`);
      }
    });
    child.stdout.on('data', (chunk) => {
      try { decoder(chunk); } catch (error) {
        process.stderr.write(`[tun] 读取 TUN 失败: ${error.message}\n`);
        cleanup(1);
      }
    });
    await Promise.race([
      helper.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待 Wintun 适配器就绪超时')), 15000)),
    ]);
    childReady = true;
    await configureAddresses({ name: args.tunName, ipv4Address: args.ipv4Address, ipv6Address: args.ipv6Address });
    const handleIncoming = (message) => {
      try {
        const payload = Buffer.from(message.data || '', 'base64');
        if (!payload.length || !message.src || !message.dst) return;
        const packet = buildIpPacket({
          src: message.src, dst: message.dst, sport: message.sport, dport: message.dport, payload,
        });
        child.stdin.write(encodeFrame(packet));
      } catch (error) {
        process.stderr.write(`[tun] 回写 TUN 失败: ${error.message}\n`);
      }
    };
    tunnel = await connectTunnel(args, {
      onS2C: handleIncoming,
      onClose: () => {
        if (!shuttingDown) {
          process.stderr.write('[tun] 远端 relay 已断开\n');
          cleanup(1);
        }
      },
    });
    await configureRoutes({ name: args.tunName, routes: deduped });
    routesInstalled = true;
    active = true;
    console.log(`[tun] 已就绪: ${args.tunName} -> ${args.server}:${args.port}`);
    console.log(`[路由] ${deduped.map((route) => route.text).join(', ')}`);
    console.log('[tun] 本地只转发 UDP；远端负责解包、地图和发包');
  } catch (error) {
    console.error(`错误: ${error.message}`);
    if (childReady) await cleanup(1);
    else if (child) { try { child.kill(); } catch { /* ignore */ } }
    process.exitCode = 1;
  }

  const shutdown = () => { cleanup(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`错误: ${error.message}`);
    process.exitCode = 1;
  });
}

export { parseCidr, encodeFrame, createFrameDecoder };
