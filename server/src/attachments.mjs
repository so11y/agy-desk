import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MiB = 1024 * 1024;
const DRAFT_TTL = 30 * 60_000;
const LINK_TTL = 24 * 60 * 60_000;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const defaultRoot = () => process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'AgyDesk', 'attachments')
  : path.join(os.tmpdir(), 'agy-desk-attachments');

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function safeBasename(value) {
  const name = path.win32.basename(String(value || ''))
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!name) return 'attachment.bin';
  const extension = path.extname(name);
  const ext = extension.slice(0, 24).replace(/[. ]+$/, '');
  const prefix = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(name) ? '_' : '';
  const stem = name.slice(0, name.length - extension.length);
  const leaf = (prefix + stem).slice(0, 120 - ext.length).replace(/[. ]+$/, '') + ext;
  // Unicode mode matches only unpaired surrogates, including a pair split by the length cap.
  return leaf.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
}

const textTypes = new Map(Object.entries({
  '.json': 'application/json', '.md': 'text/markdown', '.csv': 'text/csv',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/typescript',
  '.py': 'text/x-python', '.xml': 'application/xml', '.css': 'text/css',
}));

export function sniffFile(bytes, name, utf8 = isUtf8Text(bytes)) {
  const match = (s, offset = 0) => bytes.toString('latin1', offset, offset + s.length) === s;
  if (match('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (match('\xff\xd8\xff')) return 'image/jpeg';
  if (match('RIFF') && match('WEBP', 8)) return 'image/webp';
  if (match('GIF87a') || match('GIF89a')) return 'image/gif';
  if (match('%PDF-')) return 'application/pdf';
  if (match('RIFF') && match('WAVE', 8)) return 'audio/wav';
  if (match('fLaC')) return 'audio/flac';
  if (match('OggS') && (bytes.includes('OpusHead') || bytes.includes('vorbis'))) return 'audio/ogg';
  if (match('ftypM4A ', 4)) return 'audio/mp4';
  if (bytes[0] === 255 && (bytes[1] & 0xf6) === 0xf0) return 'audio/aac';
  if (match('ID3') || (bytes[0] === 255 && (bytes[1] & 0xe6) === 0xe2)) return 'audio/mpeg';
  if (!utf8) return 'application/octet-stream';
  return textTypes.get(path.extname(name).toLowerCase()) || 'text/plain';
}

function isUtf8Text(bytes) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return !bytes.includes(0);
  } catch { return false; }
}

export function attachmentKind(mime) {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/') || [...textTypes.values()].includes(mime)) return 'text';
  return 'file';
}

function summary({ id, name, mimeType, size, kind }) {
  return { id, name, mimeType, size, kind };
}

function verifyDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) {
    fail(503, '附件目录不能是链接或联接点');
  }
  return stat;
}

function ensureDirectory(dir) {
  const parent = path.dirname(dir);
  if (parent !== dir) ensureDirectory(parent);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
  return verifyDirectory(dir);
}

// lstat detects junctions/symlinks but not every Windows reparse tag. Check the
// root attribute once at startup, then pin the directory identity for all I/O.
function checkWindowsRoot(root) {
  if (process.platform !== 'win32') return;
  const powershell = path.win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; if ([IO.File]::GetAttributes($env:ATTACHMENT_ROOT) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }"],
    { windowsHide: true, timeout: 5000, stdio: 'ignore', env: { SystemRoot: process.env.SystemRoot, ATTACHMENT_ROOT: root } });
  } catch { fail(503, '附件目录是重解析点或无法验证'); }
}

export class AttachmentStore {
  constructor({ baseDir = defaultRoot(), now = Date.now, maxActivePerClient = 4, maxStartsPerMinute = 60 } = {}) {
    this.root = path.resolve(baseDir);
    this.now = now;
    this.maxActivePerClient = maxActivePerClient;
    this.maxStartsPerMinute = maxStartsPerMinute;
    this.entries = new Map();
    this.clients = new Map();
    this.bytes = 0;
    this.rootStat = ensureDirectory(this.root);
    checkWindowsRoot(this.root);
    this.verify();
    this.restore();
    this.sweep();
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref();
  }

  close() { clearInterval(this.timer); }

  verify(entry) {
    const root = verifyDirectory(this.root);
    if (root.dev !== this.rootStat.dev || root.ino !== this.rootStat.ino) fail(503, '附件目录已变更');
    if (entry) verifyDirectory(entry.dir);
  }

  // Never restore draft access after a restart. Only recover disk usage and expiry.
  restore() {
    for (const id of fs.readdirSync(this.root)) {
      if (!UUID.test(id)) continue;
      try {
        const dir = path.join(this.root, id);
        const stat = verifyDirectory(dir);
        const names = fs.readdirSync(dir).filter(n => n !== '.sent');
        if (names.length > 1) continue;
        const file = names.length ? path.join(dir, names[0]) : null;
        const info = file && fs.lstatSync(file);
        const sent = fs.lstatSync(path.join(dir, '.sent'), { throwIfNoEntry: false });
        if ((info && !info.isFile()) || (sent && !sent.isFile())) continue;
        const expires = sent ? sent.mtimeMs + LINK_TTL : stat.mtimeMs + DRAFT_TTL;
        const size = info?.size || 0;
        this.bytes += size;
        this.entries.set(id, { id, dir, file, size, state: 'released', expires });
      } catch {
        // Leave inaccessible or linked entries untouched. Only verified entries may be swept.
      }
    }
  }

  sweep() {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.expires <= now) this.discard(entry);
    }
    for (const [key, client] of this.clients) {
      if (!client.active && client.starts.at(-1) <= now - 60_000) this.clients.delete(key);
    }
  }

  discard(entry) {
    entry.state = 'released';
    entry.expires = 0;
    try {
      this.verify(entry);
      if (entry.file) fs.rmSync(entry.file, { force: true });
      fs.rmSync(path.join(entry.dir, '.sent'), { force: true });
      fs.rmdirSync(entry.dir);
      this.entries.delete(entry.id);
      this.bytes -= entry.size;
    } catch {
      // Windows can hold a file open briefly. Keep it charged until a later sweep succeeds.
    }
  }

  async upload(stream, { name, sessionId, client, checkCurrent }) {
    const now = this.now();
    const usage = this.clients.get(client) || { active: 0, starts: [] };
    usage.starts = usage.starts.filter(t => t > now - 60_000);
    if (usage.active >= this.maxActivePerClient || usage.starts.length >= this.maxStartsPerMinute) {
      fail(429, '上传过于频繁，请稍后重试');
    }
    const id = randomUUID();
    const dir = path.join(this.root, id);
    const entry = { id, dir, sessionId, name: safeBasename(name), state: 'uploading', size: 0 };
    usage.starts.push(now);
    this.clients.set(client, usage);
    usage.active++;
    try {
      this.verify();
      fs.mkdirSync(dir, { mode: 0o700 });
      this.entries.set(id, entry);
      this.verify(entry);
      const file = path.join(dir, entry.name);
      const handle = await fs.promises.open(file, 'wx', 0o600);
      entry.file = file;
      const header = Buffer.alloc(128);
      let decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
          checkCurrent();
          if (entry.size + chunk.length > 10 * MiB) fail(413, '单个附件不能超过 10 MiB');
          if (this.bytes + chunk.length > 500 * MiB) fail(413, '附件暂存空间不足');
          if (entry.size < header.length) chunk.copy(header, entry.size);
          entry.size += chunk.length;
          this.bytes += chunk.length;
          if (chunk.includes(0)) decoder = null;
          try { decoder?.decode(chunk, { stream: true }); } catch { decoder = null; }
          await handle.writeFile(chunk);
        }
        entry.identity = await handle.stat({ bigint: true });
      } finally { await handle.close(); }
      // Windows can finalize last-write time only when the writer closes.
      entry.modified = fs.lstatSync(file, { bigint: true }).mtimeNs;
      try { decoder?.decode(); } catch { decoder = null; }
      entry.mimeType = sniffFile(header.subarray(0, entry.size), entry.name, Boolean(decoder));
      entry.kind = attachmentKind(entry.mimeType);
      this.verify(entry);
      checkCurrent();
      entry.state = 'ready';
      entry.expires = this.now() + DRAFT_TTL;
      return summary(entry);
    } catch (err) {
      if (this.entries.has(id)) this.discard(entry);
      if (err.status) throw err;
      fail(500, '附件上传失败');
    } finally { usage.active--; }
  }

  remove(id, sessionId) {
    const entry = this.entries.get(id);
    if (entry?.state !== 'ready' || entry.sessionId !== sessionId) fail(404, '附件不存在或已发送');
    this.discard(entry);
  }

  clearDrafts(sessionId) {
    for (const entry of this.entries.values()) {
      if (entry.state === 'ready' && entry.sessionId === sessionId) this.discard(entry);
    }
  }

  claim(ids, sessionId, promptCapabilities) {
    if (ids.length > 5) fail(413, '每条消息最多 5 个附件');
    if (new Set(ids).size !== ids.length) fail(400, '附件重复');
    const now = this.now();
    const files = [];
    const expiredIds = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry?.state !== 'ready' || entry.sessionId !== sessionId || entry.expires <= now) expiredIds.push(id);
      else files.push(entry);
    }
    if (expiredIds.length) {
      throw Object.assign(new Error('附件已失效，请重新上传'), { status: 409, code: 'ATTACHMENT_EXPIRED', expiredIds });
    }
    if (files.reduce((n, f) => n + f.size, 0) > 20 * MiB) fail(413, '附件总大小不能超过 20 MiB');
    // Reserve native image/audio blocks first. Oversized context falls back to file links.
    const inlineMedia = file => (file.kind === 'image' && promptCapabilities?.image === true) ||
      (file.kind === 'audio' && promptCapabilities?.audio === true);
    let media = 8 * MiB - files.reduce((n, f) => n + (inlineMedia(f) ? f.size : 0), 0);
    if (media < 0) fail(413, '图片和音频总大小不能超过 8 MiB');
    let text = 128 * 1024;
    for (const file of files) {
      file.state = 'queued';
      file.expires = Infinity;
      const inlineResource = promptCapabilities?.embeddedContext === true &&
        ((file.kind === 'pdf' && file.size <= media) || (file.kind === 'text' && file.size <= text));
      file.link = !inlineMedia(file) && !inlineResource;
      if (!file.link && file.kind === 'pdf') media -= file.size;
      if (!file.link && file.kind === 'text') text -= file.size;
    }
    return files.map(summary);
  }

  async buildPromptBlocks(attachments) {
    const blocks = [];
    for (const { id } of attachments) {
      const entry = this.entries.get(id);
      if (entry?.state !== 'queued') fail(409, '附件已失效');
      entry.state = 'in_use';
      this.verify(entry);
      const { file, kind, name, size, mimeType } = entry;
      const verifyFile = stat => {
        if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(size) ||
            stat.dev !== entry.identity.dev || stat.ino !== entry.identity.ino ||
            stat.mtimeNs !== entry.modified) fail(409, '附件文件已变更');
      };
      verifyFile(fs.lstatSync(file, { bigint: true }));
      const uri = pathToFileURL(file).href;
      if (entry.link) {
        // Retain links through a crash during a long turn. Unsent releases remove this marker.
        fs.writeFileSync(path.join(entry.dir, '.sent'), '', { flag: 'wx' });
        blocks.push({ type: 'resource_link', name, uri, size, mimeType });
      } else {
        const handle = await fs.promises.open(file, 'r');
        let data;
        try {
          verifyFile(await handle.stat({ bigint: true }));
          data = await handle.readFile(kind === 'text' ? 'utf8' : 'base64');
        } finally { await handle.close(); }
        if (kind === 'image' || kind === 'audio') blocks.push({ type: kind, mimeType, data });
        else blocks.push({ type: 'resource', resource: { uri, mimeType, [kind === 'text' ? 'text' : 'blob']: data } });
      }
    }
    return blocks;
  }

  release(attachments, sent = false) {
    for (const { id } of attachments) {
      const entry = this.entries.get(id);
      if (!entry || entry.state === 'released') continue;
      if (sent && entry.link) {
        entry.state = 'released';
        entry.expires = this.now() + LINK_TTL;
        try {
          this.verify(entry);
          const now = new Date(this.now());
          fs.utimesSync(path.join(entry.dir, '.sent'), now, now);
        } catch { /* In-memory expiry still applies. */ }
      } else this.discard(entry);
    }
  }
}
