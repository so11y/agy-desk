import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { childEnvironment } from './discovery.mjs';
import QRCode from 'qrcode';

const STATE_DIR = path.join(os.homedir(), '.gemini', 'agy-desk');

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonFile(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // ignore persistence errors
  }
}

function parseJsonBlock(raw) {
  const text = String(raw || '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function extractDevtunnelPublicUrl(line) {
  const matches = String(line || '').match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.devtunnels\.ms(?::\d+)?/gi) || [];
  return matches.find((u) => !/-inspect\./i.test(u) && !/:\d+$/.test(u)) || null;
}

export function parseDevtunnelDeviceCode(text) {
  const str = String(text || '');
  const url = str.match(/https:\/\/[^\s]+(?:device|devicelogin)[^\s]*/i)?.[0]?.replace(/[.,;]+$/, '') || null;
  const code = str.match(/enter\s+the\s+code[:\s]+([A-Z0-9-]{4,20})/i)?.[1] || null;
  return url && code ? { verificationUrl: url, userCode: code } : null;
}

export function parseDevtunnelUserOutput(raw) {
  const text = String(raw || '').trim();
  if (!text) return { loggedIn: false, account: null, provider: null };
  try {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      const json = JSON.parse(text.slice(start, end + 1));
      const statusStr = String(json.status || '');
      const notLoggedIn = /not\s+logged\s+in/i.test(statusStr);
      const account =
        json.username || json.userName || json.account || json.user || json.email ||
        statusStr.match(/logged\s+in\s+as\s+([^\s]+)\s+using/i)?.[1] || null;
      const provider =
        json.provider || json.accountType ||
        statusStr.match(/using\s+([^.\s]+)/i)?.[1] || null;
      const loggedIn = !notLoggedIn && Boolean(account || /logged\s+in/i.test(statusStr));
      return { loggedIn, account: loggedIn ? account : null, provider: loggedIn ? provider : null };
    }
  } catch {
    // fall through to text parsing
  }
  if (/not\s+logged\s+in/i.test(text)) {
    return { loggedIn: false, account: null, provider: null };
  }
  const m = text.match(/logged\s+in\s+as\s+([^\s]+)(?:\s+using\s+([^.\r\n]+))?/i);
  if (m) {
    return { loggedIn: true, account: m[1] || null, provider: m[2]?.trim() || null };
  }
  return { loggedIn: false, account: null, provider: null };
}

function runCommandOutput(file, args, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
      env: childEnvironment(),
    }, (err, stdout, stderr) => {
      if (err && !stdout && !stderr) return reject(err);
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function detectLanIp() {
  const nets = os.networkInterfaces();
  const preferred = [];
  const fallback = [];

  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    const isVirtual = /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Tailscale|Clash|Meta/i.test(name);
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      if (isVirtual) fallback.push(addr.address);
      else preferred.push(addr.address);
    }
  }
  return preferred[0] || fallback[0] || '127.0.0.1';
}

export class TunnelManager extends EventEmitter {
  constructor({ port, stateDir = STATE_DIR }) {
    super();
    this.port = port;
    this.stateDir = stateDir;
    this.pairingFile = path.join(stateDir, 'agy-desk-pairing.json');
    this.tunnelFile = path.join(stateDir, 'agy-desk-tunnel.json');
    this.token = this.loadOrCreatePairingToken();
    this.tokenVersion = 1;
    this.mode = 'lan'; // lan | devtunnel | cloudflared | custom_url
    this.status = 'idle'; // idle | starting | running | error
    this.publicUrl = null;
    this.error = null;
    this.logs = [];
    this.child = null;
    this.loginChild = null;
    this.loginTimer = null;
    this.devtunnelOpSeq = 0;
    this.devtunnelAuth = {
      status: 'unknown', // unknown | checking | logged_out | logging_in | logged_in | error
      loggedIn: false,
      account: null,
      provider: null,
      verificationUrl: null,
      userCode: null,
      error: null,
    };
  }

  loadOrCreatePairingToken() {
    const saved = readJsonFile(this.pairingFile);
    if (typeof saved?.token === 'string' && /^[A-Za-z0-9_-]{20,128}$/.test(saved.token)) {
      return saved.token;
    }
    const fresh = crypto.randomBytes(18).toString('base64url');
    writeJsonFile(this.pairingFile, { token: fresh });
    return fresh;
  }

  getLanBaseUrl() {
    return `http://${detectLanIp()}:${this.port}`;
  }

  getActiveBaseUrl() {
    if (this.publicUrl) return this.publicUrl.replace(/\/+$/, '');
    return this.getLanBaseUrl();
  }

  getPairingUrl() {
    return `${this.getActiveBaseUrl()}/?token=${encodeURIComponent(this.token)}`;
  }

  getLanPairingUrl() {
    return `${this.getLanBaseUrl()}/?token=${encodeURIComponent(this.token)}`;
  }

  snapshot() {
    return {
      port: this.port,
      mode: this.mode,
      status: this.status,
      lanUrl: this.getLanBaseUrl(),
      lanPairingUrl: this.getLanPairingUrl(),
      publicUrl: this.publicUrl,
      pairingUrl: this.getPairingUrl(),
      tokenVersion: this.tokenVersion,
      error: this.error,
      logs: this.logs.slice(-8),
      devtunnelAuth: { ...this.devtunnelAuth },
    };
  }

  emitChange() {
    this.emit('change', this.snapshot());
  }

  rotateToken() {
    this.token = crypto.randomBytes(18).toString('base64url');
    writeJsonFile(this.pairingFile, { token: this.token });
    this.tokenVersion += 1;
    this.emit('token_rotated', this.token);
    this.emitChange();
    return this.snapshot();
  }

  verifyToken(candidate) {
    if (!candidate || typeof candidate !== 'string') return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.token);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async renderQrPngBuffer() {
    return QRCode.toBuffer(this.getPairingUrl(), {
      type: 'png',
      width: 280,
      margin: 2,
      color: {
        dark: '#111318',
        light: '#FFFFFF',
      },
    });
  }

  setManualUrl(url) {
    const raw = String(url ?? '').trim();
    if (!raw) return this.stop();
    let parsed;
    try { parsed = new URL(raw); } catch { throw new Error('请输入有效的公网地址'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.pathname !== '/' || parsed.search || parsed.hash || raw.length > 1024) {
      throw new Error('请输入 http 或 https 公网根地址，不含凭据、路径、查询或片段');
    }
    this.stopProcessOnly();
    this.mode = 'custom_url';
    this.publicUrl = parsed.origin;
    this.status = 'running';
    this.error = null;
    this.emitChange();
    return this.snapshot();
  }

  startCloudflared(cloudflaredPath) {
    this.stopProcessOnly();
    this.mode = 'cloudflared';
    this.publicUrl = null;
    this.error = null;
    if (!cloudflaredPath) {
      this.status = 'error';
      this.error = '未检测到 cloudflared，请先安装或使用手动公网地址';
      this.emitChange();
      throw new Error(this.error);
    }
    this.status = 'starting';
    this.emitChange();
    let child;
    const finish = (error) => {
      if (this.child !== child) return;
      this.stopProcessOnly();
      this.publicUrl = null;
      this.error = error;
      this.status = error ? 'error' : 'idle';
      this.emitChange();
    };
    try {
      child = spawn(cloudflaredPath, ['tunnel', '--url', `http://127.0.0.1:${this.port}`], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, env: childEnvironment(),
      });
    } catch (err) {
      this.status = 'error';
      this.error = err.message;
      this.emitChange();
      throw err;
    }
    this.child = child;
    child.on('error', err => finish(err.message));
    child.on('exit', code => finish(code ? `cloudflared 已退出 (code=${code})` : null));
    for (const stream of [child.stdout, child.stderr]) {
      let tail = '';
      const record = (line) => {
        if (this.child !== child || !line.trim()) return;
        this.logs.push(line.trim().slice(0, 1024));
        if (this.logs.length > 30) this.logs.shift();
        const url = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s/|]|$)/i)?.[0];
        if (url && this.publicUrl !== url) {
          this.publicUrl = url;
          this.status = 'running';
          this.emitChange();
        }
      };
      stream.setEncoding('utf8');
      stream.on('error', err => finish(err.message));
      stream.on('data', chunk => {
        const lines = (tail + chunk).split(/\r?\n/);
        tail = lines.pop().slice(-4096);
        lines.forEach(record);
      });
      stream.on('end', () => record(tail));
    }
    return this.snapshot();
  }

  async checkDevtunnelAuth(devtunnelPath) {
    if (!devtunnelPath) {
      this.devtunnelAuth = {
        status: 'error',
        loggedIn: false,
        account: null,
        provider: null,
        verificationUrl: null,
        userCode: null,
        error: '未检测到内置 devtunnel.exe',
      };
      this.emitChange();
      return this.devtunnelAuth;
    }
    if (this.loginChild) {
      return this.devtunnelAuth;
    }
    try {
      const { stdout, stderr } = await runCommandOutput(devtunnelPath, ['user', 'show', '-j'], 12_000);
      const parsed = parseDevtunnelUserOutput(stdout || stderr);
      this.devtunnelAuth = {
        status: parsed.loggedIn ? 'logged_in' : 'logged_out',
        loggedIn: parsed.loggedIn,
        account: parsed.account,
        provider: parsed.provider,
        verificationUrl: null,
        userCode: null,
        error: null,
      };
    } catch (err) {
      this.devtunnelAuth = {
        status: 'error',
        loggedIn: false,
        account: null,
        provider: null,
        verificationUrl: null,
        userCode: null,
        error: err.message,
      };
    }
    this.emitChange();
    return this.devtunnelAuth;
  }

  loginDevtunnel(devtunnelPath, { provider = 'microsoft', autoStartOnSuccess = false } = {}) {
    if (!devtunnelPath) {
      throw new Error('未检测到内置 devtunnel.exe');
    }
    if (this.loginChild) {
      return this.snapshot();
    }
    const isGitHub = provider === 'github';
    const providerLabel = isGitHub ? 'GitHub' : 'Microsoft';
    this.error = null;
    this.devtunnelAuth = {
      status: 'logging_in',
      loggedIn: false,
      account: null,
      provider: providerLabel,
      verificationUrl: null,
      userCode: null,
      error: null,
    };
    this.emitChange();

    let child;
    try {
      child = spawn(devtunnelPath, ['user', 'login', isGitHub ? '--github' : '--entra', '-d'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: childEnvironment(),
      });
    } catch (err) {
      this.devtunnelAuth = {
        status: 'error',
        loggedIn: false,
        account: null,
        provider: null,
        verificationUrl: null,
        userCode: null,
        error: err.message,
      };
      this.emitChange();
      throw err;
    }

    this.loginChild = child;
    let out = '';
    const collect = (chunk) => {
      if (this.loginChild !== child) return;
      out = (out + chunk).slice(-8192);
      const parsed = parseDevtunnelDeviceCode(out);
      if (parsed && (this.devtunnelAuth.userCode !== parsed.userCode || this.devtunnelAuth.verificationUrl !== parsed.verificationUrl)) {
        this.devtunnelAuth = {
          ...this.devtunnelAuth,
          verificationUrl: parsed.verificationUrl,
          userCode: parsed.userCode,
        };
        this.emitChange();
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    this.loginTimer = setTimeout(() => {
      if (this.loginChild === child) {
        try { child.kill(); } catch {}
      }
    }, 5 * 60_000);

    const finalize = async (code, errMsg) => {
      if (this.loginChild !== child) return;
      clearTimeout(this.loginTimer);
      this.loginTimer = null;
      this.loginChild = null;
      if (errMsg) {
        this.devtunnelAuth = {
          status: 'error',
          loggedIn: false,
          account: null,
          provider: null,
          verificationUrl: null,
          userCode: null,
          error: errMsg,
        };
        this.emitChange();
        return;
      }
      const auth = await this.checkDevtunnelAuth(devtunnelPath);
      if (auth.loggedIn) {
        if (autoStartOnSuccess) {
          void this.launchDevtunnelHost(devtunnelPath).catch(() => {});
        }
      } else {
        this.devtunnelAuth = {
          status: 'logged_out',
          loggedIn: false,
          account: null,
          provider: null,
          verificationUrl: null,
          userCode: null,
          error: code ? `${isGitHub ? 'GitHub' : '微软'}账号登录未完成或已取消，请重试` : null,
        };
        this.emitChange();
      }
    };

    child.on('error', (err) => { void finalize(1, err.message); });
    child.on('exit', (code) => { void finalize(code ?? 0, null); });
    return this.snapshot();
  }

  async logoutDevtunnel(devtunnelPath) {
    this.stopLoginOnly();
    if (this.mode === 'devtunnel') {
      this.stop();
    }
    if (devtunnelPath) {
      try {
        await runCommandOutput(devtunnelPath, ['user', 'logout', '-j'], 10_000);
      } catch {
        // ignore logout failure
      }
    }
    try { fs.unlinkSync(this.tunnelFile); } catch {}
    this.devtunnelAuth = {
      status: 'logged_out',
      loggedIn: false,
      account: null,
      provider: null,
      verificationUrl: null,
      userCode: null,
      error: null,
    };
    this.emitChange();
    return this.snapshot();
  }

  async startDevtunnel(devtunnelPath, { provider = 'microsoft' } = {}) {
    if (!devtunnelPath) {
      this.status = 'error';
      this.error = '未检测到内置 devtunnel.exe';
      this.emitChange();
      throw new Error(this.error);
    }
    if (this.loginChild) {
      return this.snapshot();
    }
    const auth = await this.checkDevtunnelAuth(devtunnelPath);
    if (!auth.loggedIn) {
      return this.loginDevtunnel(devtunnelPath, { provider, autoStartOnSuccess: true });
    }
    return this.launchDevtunnelHost(devtunnelPath);
  }

  async showDevtunnel(devtunnelPath, tunnelId) {
    if (!tunnelId) return null;
    const { code, stdout } = await runCommandOutput(devtunnelPath, ['show', tunnelId, '-j'], 15_000);
    if (code !== 0) return null;
    const parsed = parseJsonBlock(stdout);
    const t = parsed?.tunnel;
    if (!t?.tunnelId) return null;
    const hasAnonymous = Array.isArray(t.accessControl) && t.accessControl.some(
      (ac) => String(ac?.type || '').toLowerCase() === 'anonymous'
    );
    return hasAnonymous ? t : null;
  }

  async ensurePersistentDevtunnel(devtunnelPath) {
    const account = this.devtunnelAuth.account || null;
    let tunnel = null;

    // 1. Reuse saved tunnelId if it belongs to the same account and still exists.
    const saved = readJsonFile(this.tunnelFile);
    if (saved?.tunnelId && (!account || !saved.account || saved.account === account)) {
      tunnel = await this.showDevtunnel(devtunnelPath, saved.tunnelId);
    }

    // 2. Otherwise look for an existing 'agy-desk' labeled tunnel on this account.
    if (!tunnel) {
      const { code, stdout } = await runCommandOutput(devtunnelPath, ['list', '-j'], 15_000);
      if (code === 0) {
        const list = parseJsonBlock(stdout)?.tunnels || [];
        const match = list.find((t) => Array.isArray(t.labels) && t.labels.includes('agy-desk'));
        if (match?.tunnelId) {
          tunnel = await this.showDevtunnel(devtunnelPath, match.tunnelId);
        }
      }
    }

    // 3. Create a persistent 30-day anonymous tunnel once.
    if (!tunnel) {
      const { code, stdout, stderr } = await runCommandOutput(devtunnelPath, [
        'create',
        '--allow-anonymous',
        '--expiration', '30d',
        '--host-header', 'unchanged',
        '--origin-header', 'unchanged',
        '-l', 'agy-desk',
        '-j',
      ], 20_000);
      const created = parseJsonBlock(stdout)?.tunnel;
      if (code !== 0 || !created?.tunnelId) {
        throw new Error((stderr || stdout || '创建固定公网隧道失败').trim().slice(0, 200));
      }
      tunnel = created;
    }

    const tunnelId = tunnel.tunnelId;
    const existingPort = (tunnel.ports || []).find((p) => Number(p.portNumber) === Number(this.port));
    let portUri = existingPort?.portUri ? extractDevtunnelPublicUrl(existingPort.portUri) : null;

    if (!existingPort) {
      const { code, stdout, stderr } = await runCommandOutput(devtunnelPath, [
        'port', 'create', tunnelId,
        '-p', String(this.port),
        '--protocol', 'http',
        '--host-header', 'unchanged',
        '--origin-header', 'unchanged',
        '-j',
      ], 20_000);
      if (code !== 0 && !/already\s+exists/i.test(stderr + stdout)) {
        throw new Error((stderr || stdout || '配置隧道端口失败').trim().slice(0, 200));
      }
      const createdPort = parseJsonBlock(stdout)?.port;
      if (createdPort?.portUri) {
        portUri = extractDevtunnelPublicUrl(createdPort.portUri);
      } else {
        const refreshed = await this.showDevtunnel(devtunnelPath, tunnelId);
        const matchPort = (refreshed?.ports || []).find((p) => Number(p.portNumber) === Number(this.port));
        if (matchPort?.portUri) portUri = extractDevtunnelPublicUrl(matchPort.portUri);
      }
    }

    writeJsonFile(this.tunnelFile, { tunnelId, account, port: this.port, portUri });
    return { tunnelId, portUri };
  }

  async launchDevtunnelHost(devtunnelPath) {
    this.stopProcessOnly();
    const op = ++this.devtunnelOpSeq;
    this.mode = 'devtunnel';
    this.publicUrl = null;
    this.error = null;
    this.status = 'starting';
    this.emitChange();

    let persistent;
    try {
      persistent = await this.ensurePersistentDevtunnel(devtunnelPath);
    } catch (err) {
      if (op !== this.devtunnelOpSeq) return this.snapshot();
      this.mode = 'lan';
      this.status = 'error';
      this.error = err.message;
      this.emitChange();
      throw err;
    }
    if (op !== this.devtunnelOpSeq) return this.snapshot();

    let child;
    const finish = (error) => {
      if (this.child !== child) return;
      this.stopProcessOnly();
      this.publicUrl = null;
      this.error = error;
      this.status = error ? 'error' : 'idle';
      if (!error) this.mode = 'lan';
      this.emitChange();
    };
    try {
      child = spawn(devtunnelPath, ['host', persistent.tunnelId], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: childEnvironment(),
      });
    } catch (err) {
      this.status = 'error';
      this.error = err.message;
      this.emitChange();
      throw err;
    }

    this.child = child;
    let authExpired = false;
    child.on('error', err => finish(err.message));
    child.on('exit', code => {
      if (authExpired) {
        this.devtunnelAuth = {
          status: 'logged_out',
          loggedIn: false,
          account: null,
          provider: null,
          verificationUrl: null,
          userCode: null,
          error: '隧道登录已失效，请重新登录',
        };
        finish('隧道登录已失效，请重新登录');
        return;
      }
      finish(code ? `公网隧道已退出 (code=${code})` : null);
    });

    for (const stream of [child.stdout, child.stderr]) {
      let tail = '';
      const record = (line) => {
        if (this.child !== child || !line.trim()) return;
        const clean = line.trim().slice(0, 1024);
        this.logs.push(clean);
        if (this.logs.length > 30) this.logs.shift();
        if (/not\s+logged\s+in|unauthorized|login\s+required/i.test(clean)) {
          authExpired = true;
        }
        const url = extractDevtunnelPublicUrl(clean) ||
          (/ready\s+to\s+accept\s+connections/i.test(clean) ? persistent.portUri : null);
        if (url && this.publicUrl !== url) {
          this.publicUrl = url;
          this.status = 'running';
          this.error = null;
          this.emitChange();
        }
      };
      stream.setEncoding('utf8');
      stream.on('error', err => finish(err.message));
      stream.on('data', chunk => {
        const lines = (tail + chunk).split(/\r?\n/);
        tail = lines.pop().slice(-4096);
        lines.forEach(record);
      });
      stream.on('end', () => record(tail));
    }
    return this.snapshot();
  }

  stopLoginOnly() {
    clearTimeout(this.loginTimer);
    this.loginTimer = null;
    const loginChild = this.loginChild;
    this.loginChild = null;
    if (loginChild && loginChild.exitCode == null) {
      try { loginChild.kill(); } catch {}
    }
  }

  stopProcessOnly() {
    ++this.devtunnelOpSeq;
    const child = this.child;
    this.child = null;
    this.logs = [];
    if (child && child.exitCode == null) {
      try { child.kill(); } catch {}
    }
  }

  stop() {
    this.stopLoginOnly();
    this.stopProcessOnly();
    this.mode = 'lan';
    this.status = 'idle';
    this.publicUrl = null;
    this.error = null;
    if (this.devtunnelAuth.status === 'logging_in') {
      this.devtunnelAuth = {
        ...this.devtunnelAuth,
        status: 'logged_out',
        verificationUrl: null,
        userCode: null,
      };
    }
    this.emitChange();
    return this.snapshot();
  }
}
