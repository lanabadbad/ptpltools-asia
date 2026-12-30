// Local packet sender: keeps a small Python/Scapy helper warm so that a UI
// click can be transmitted within milliseconds of the next observed client
// KCP packet. Python is only used for raw Npcap transmission; all game
// protocol logic, key material and packet construction stays in Node.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HELPER_PATH = fileURLToPath(new URL('./helpers/send_packet.py', import.meta.url));
const PARENT_SCAPY_PATH = fileURLToPath(new URL('../../tools/scapy-py', import.meta.url));
const LOCAL_SCAPY_PATH = fileURLToPath(new URL('../tools/scapy-py', import.meta.url));
const DSH_PYTHON = path.join(
  os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe',
);

function existingPath(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!path.isAbsolute(candidate) || fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export class LocalPacketSender {
  constructor({ pythonPath = null, scapyPath = null, logger = null } = {}) {
    this.pythonPath = pythonPath;
    this.scapyPath = scapyPath;
    this.logger = logger;
    this.child = null;
    this.ready = false;
    this.startPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutReader = null;
    this.stderrTail = '';
  }

  _resolvePython() {
    return existingPath([
      this.pythonPath,
      process.env.NETWORK_MAP_PYTHON,
      DSH_PYTHON,
      'python',
      'python3',
    ]);
  }

  _resolveScapyPath() {
    return existingPath([
      this.scapyPath,
      process.env.NETWORK_MAP_SCAPY_PATH,
      PARENT_SCAPY_PATH,
      LOCAL_SCAPY_PATH,
      path.join(process.cwd(), 'tools', 'scapy-py'),
      path.join(process.cwd(), '..', 'tools', 'scapy-py'),
    ]) || PARENT_SCAPY_PATH;
  }

  ensureReady() {
    if (this.ready && this.child) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().catch((error) => {
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  _start() {
    const python = this._resolvePython();
    if (!python) throw new Error('找不到可用的 Python；可用 --send-python 指定 python.exe 路径');
    const scapyPath = this._resolveScapyPath();
    const child = spawn(python, ['-u', HELPER_PATH, '--scapy-path', scapyPath], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.ready = false;
    this.stderrTail = '';

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (text) => {
        this.stderrTail = (this.stderrTail + text).slice(-2000);
      });
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`本地发包 helper 启动超时: ${this.stderrTail || python}`));
      }, 15000);

      this.stdoutReader = readline.createInterface({ input: child.stdout });
      this.stdoutReader.on('line', (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (message.ready === true) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.ready = true;
          this.logger?.(`发包 helper 已就绪: ${python} (${scapyPath})`);
          resolve();
          return;
        }
        if (message.id !== undefined) {
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.ok) pending.resolve();
          else pending.reject(new Error(message.error || '本地发包 helper 发送失败'));
        }
      });

      const finish = (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
        this.ready = false;
        this.startPromise = null;
        this.child = null;
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pending.clear();
      };
      child.once('error', (error) => finish(new Error(`无法启动 Python 发包 helper: ${error.message}`)));
      child.once('close', (code, signal) => finish(
        new Error(`本地发包 helper 已退出 code=${code}${signal ? ` signal=${signal}` : ''} ${this.stderrTail}`.trim()),
      ));
    });
  }

  async send({ src, sport, dst, dport, payloadHex }) {
    await this.ensureReady();
    if (!this.child || !this.child.stdin.writable) throw new Error('本地发包 helper 不可用');
    const id = this.nextId++;
    const line = `${JSON.stringify({ id, src, sport, dst, dport, payloadHex })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('本地发包 helper 响应超时'));
      }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(line);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  stop() {
    this.stdoutReader?.close();
    try {
      this.child?.stdin?.end();
    } catch { /* ignore */ }
    try {
      this.child?.kill();
    } catch { /* ignore */ }
    this.child = null;
    this.ready = false;
  }
}
