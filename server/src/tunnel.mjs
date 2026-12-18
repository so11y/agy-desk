import os from 'node:os';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { spawn } from 'node:child_process';
import { childEnvironment } from './discovery.mjs';
import QRCode from 'qrcode';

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
  constructor({ port }) {
    super();
    this.port = port;
    this.token = crypto.randomBytes(18).toString('base64url');
    this.tokenVersion = 1;
    this.mode = 'lan'; // lan | cloudflared | custom_url
    this.status = 'idle'; // idle | starting | running | error
    this.publicUrl = null;
    this.error = null;
    this.logs = [];
    this.child = null;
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
    };
  }

  emitChange() {
    this.emit('change', this.snapshot());
  }

  rotateToken() {
    this.token = crypto.randomBytes(18).toString('base64url');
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

  stopProcessOnly() {
    const child = this.child;
    this.child = null;
    this.logs = [];
    if (child && child.exitCode == null) {
      try { child.kill(); } catch {}
    }
  }

  stop() {
    this.stopProcessOnly();
    this.mode = 'lan';
    this.status = 'idle';
    this.publicUrl = null;
    this.error = null;
    this.emitChange();
    return this.snapshot();
  }
}
