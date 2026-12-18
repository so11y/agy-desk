import os from 'node:os';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { spawn } from 'node:child_process';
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
    this.mode = 'lan'; // lan | cloudflared | custom_url | custom_cmd
    this.status = 'idle'; // idle | starting | running | error
    this.publicUrl = null;
    this.customCommand = '';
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
      customCommand: this.customCommand,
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
    this.stopProcessOnly();
    const cleaned = String(url || '').trim().replace(/\/+$/, '');
    if (!cleaned) {
      this.mode = 'lan';
      this.publicUrl = null;
      this.status = 'idle';
      this.error = null;
      this.emitChange();
      return this.snapshot();
    }
    if (!/^https?:\/\//i.test(cleaned)) {
      throw new Error('地址必须以 http:// 或 https:// 开头');
    }
    this.mode = 'custom_url';
    this.publicUrl = cleaned;
    this.status = 'running';
    this.error = null;
    this.emitChange();
    return this.snapshot();
  }

  startCloudflared(cloudflaredPath) {
    this.stopProcessOnly();
    if (!cloudflaredPath) {
      this.mode = 'cloudflared';
      this.status = 'error';
      this.error = '本机未检测到 cloudflared，可先安装（winget install Cloudflare.cloudflared）或在下方填入 VS Code 隧道 / frpc 地址';
      this.emitChange();
      throw new Error(this.error);
    }

    this.mode = 'cloudflared';
    this.status = 'starting';
    this.publicUrl = null;
    this.error = null;
    this.logs = [];
    this.emitChange();

    const child = spawn(cloudflaredPath, ['tunnel', '--url', `http://127.0.0.1:${this.port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const handleChunk = (buf) => {
      const text = buf.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.logs.push(trimmed);
        if (this.logs.length > 30) this.logs.shift();
        const match = trimmed.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match && this.publicUrl !== match[0]) {
          this.publicUrl = match[0];
          this.status = 'running';
          this.error = null;
          this.emitChange();
        }
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        if (this.status !== 'idle') {
          this.status = code ? 'error' : 'idle';
          this.error = code ? `cloudflared 已退出 (code=${code})` : null;
          this.publicUrl = null;
          this.emitChange();
        }
      }
    });

    return this.snapshot();
  }

  startCustomCommand(command, expectedUrl) {
    this.stopProcessOnly();
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('请填写要运行的隧道命令（如 frpc -c frpc.toml）');

    this.mode = 'custom_cmd';
    this.customCommand = cmd;
    this.status = 'starting';
    this.publicUrl = expectedUrl ? String(expectedUrl).trim().replace(/\/+$/, '') : null;
    this.error = null;
    this.logs = [];
    this.emitChange();

    const child = spawn(cmd, {
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const handleChunk = (buf) => {
      const text = buf.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.logs.push(trimmed);
        if (this.logs.length > 30) this.logs.shift();
        if (!this.publicUrl) {
          const match = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
          if (match) {
            this.publicUrl = match[0].replace(/\/+$/, '');
          }
        }
        if (this.status === 'starting') {
          this.status = 'running';
          this.emitChange();
        }
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);
    if (this.publicUrl) {
      this.status = 'running';
      this.emitChange();
    }

    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        if (this.status !== 'idle') {
          this.status = code ? 'error' : 'idle';
          this.error = code ? `隧道命令已退出 (code=${code})` : null;
          this.emitChange();
        }
      }
    });

    return this.snapshot();
  }

  stopProcessOnly() {
    if (this.child) {
      try { this.child.kill(); } catch {}
      this.child = null;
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
