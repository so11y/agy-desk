import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { discoverAgents } from './discovery.mjs';
import { AgyAcpHub } from './acp-hub.mjs';
import { AttachmentStore } from './attachments.mjs';
import { TunnelManager } from './tunnel.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const STATIC_FILES = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['public/styles.css', CSS]],
  ['/js/app.js', ['public/js/app.js', JS]],
  ['/js/markdown.js', ['public/js/markdown.js', JS]],
  ['/js/timeline.js', ['public/js/timeline.js', JS]],
  ['/assets/gemini.svg', ['public/assets/gemini.svg', 'image/svg+xml; charset=utf-8']],
  ['/vendor/marked.esm.js', ['node_modules/marked/lib/marked.esm.js', JS]],
  ['/vendor/purify.es.mjs', ['node_modules/dompurify/dist/purify.es.mjs', JS]],
  ['/vendor/highlight.es.min.js', ['node_modules/@highlightjs/cdn-assets/es/highlight.min.js', JS]],
  ['/vendor/github.min.css', ['node_modules/@highlightjs/cdn-assets/styles/github.min.css', CSS]],
]);
const PORT = Number(process.env.AGY_DESK_PORT || 3188);
const adminToken = process.env.AGY_DESK_ADMIN_TOKEN;
const runtimeFile = process.env.AGY_DESK_RUNTIME_FILE || path.resolve(path.dirname(scriptPath), '../../logs/runtime.json');
if (!adminToken || !/^[a-f0-9]{64}$/i.test(adminToken) || !Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('请通过 start.cmd 启动网关，检查管理员凭据和端口');
}
const attachments = new AttachmentStore();
const hub = new AgyAcpHub({ defaultCwd: process.env.AGY_DESK_CWD || os.homedir(), attachments });
const tunnel = new TunnelManager({ port: PORT });
void tunnel.checkDevtunnelAuth(discoverAgents(true).tunnelTools.devtunnel);
const instanceId = crypto.randomUUID();
let revision = 0;
let stopping = false;

function equalToken(value, expected) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieToken(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const item = part.trim();
    if (item.startsWith('agy_desk_token=')) {
      try { return decodeURIComponent(item.slice('agy_desk_token='.length)); } catch { return null; }
    }
  }
  return null;
}

function isHttps(req) {
  return Boolean(
    req.socket.encrypted ||
    req.headers['x-forwarded-proto'] === 'https' ||
    (tunnel.publicUrl?.startsWith('https://') && req.headers.host?.toLowerCase() === new URL(tunnel.publicUrl).host)
  );
}

function pairingCookie(req, token) {
  return 'agy_desk_token=' + encodeURIComponent(token) + '; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax' +
    (isHttps(req) ? '; Secure' : '');
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

// Use only configured origins. A reverse proxy can rewrite Host to the local upstream.
function requestContext(req) {
  const { headers } = req;
  const raw = req.url;
  if (!raw?.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) fail(400, '无效请求路径');
  const url = new URL(raw, 'http://localhost');
  const localHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const addr of addresses || []) if (addr.family === 'IPv4') localHosts.add(addr.address);
  }
  const allowed = new Set([...localHosts].map(host => new URL('http://' + host + ':' + PORT).origin));
  if (tunnel.publicUrl) allowed.add(new URL(tunnel.publicUrl).origin);
  const host = headers.host?.toLowerCase();
  const origin = headers.origin;
  const forwarded = Object.keys(headers).some(k => k.startsWith('x-forwarded-') || k === 'forwarded');
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const localHost = ['127.0.0.1', 'localhost', '[::1]'].some(name => host === name + (PORT === 80 ? '' : ':' + PORT));
  if (!host || ![...allowed].some(o => new URL(o).host === host)) fail(403, '无效主机');
  if (origin !== undefined && (!allowed.has(origin) ||
      (new URL(origin).host !== host && !(loopback && localHost && origin === tunnel.publicUrl)))) {
    fail(403, '来源不受信任');
  }
  const admin = loopback && localHost && !forwarded && origin === undefined &&
    equalToken(headers['x-agy-desktop-token'], adminToken);
  const bearer = headers.authorization?.startsWith('Bearer ') ? headers.authorization.slice(7).trim() : null;
  const remote = tunnel.verifyToken(bearer || cookieToken(req));
  if ((req.method === 'POST' || headers.upgrade) && !admin && !origin && !tunnel.verifyToken(bearer)) {
    fail(403, '缺少可信来源');
  }
  return { pathname: url.pathname, url, admin, remote, version: tunnel.tokenVersion };
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) fail(413, '请求体过大');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { fail(400, '无效的 JSON 请求体'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, '需要 JSON 对象');
  return data;
}

function sendJson(res, status, data, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

const clients = new Set();

function buildRemoteSnapshot() {
  const { agents } = discoverAgents();
  return {
    instanceId, revision: ++revision, agents, agy: hub.snapshot(),
    clients: { total: clients.size, remote: [...clients].filter(c => !c.admin).length },
    tunnel: { mode: tunnel.mode, status: tunnel.status },
  };
}

function buildDesktopSnapshot(base = buildRemoteSnapshot()) {
  return { ...base, tunnelTools: discoverAgents().tunnelTools, tunnel: tunnel.snapshot() };
}

let broadcastTimer;
function broadcast(type = 'state') {
  clearTimeout(broadcastTimer);
  broadcastTimer = null;
  if (stopping || !clients.size) return;
  const base = buildRemoteSnapshot();
  let desktop, remote;
  for (const { ws, admin } of clients) {
    if (ws.readyState !== 1) continue;
    if (ws.bufferedAmount > 2 * 1024 * 1024) { ws.terminate(); continue; }
    if (admin) desktop ??= JSON.stringify({ type, snapshot: buildDesktopSnapshot(base) });
    else remote ??= JSON.stringify({ type, snapshot: base });
    ws.send(admin ? desktop : remote, err => { if (err) ws.terminate(); });
  }
}

hub.on('change', ({ type }) => {
  if (type === 'update') broadcastTimer ??= setTimeout(() => broadcast(type), 40);
  else broadcast(type);
});
tunnel.on('change', () => broadcast('tunnel'));
tunnel.on('token_rotated', () => {
  attachments.clearDrafts(hub.sessionId);
  for (const client of clients) {
    if (!client.admin) {
      clients.delete(client);
      client.ws.close(4001, 'Token rotated');
    }
  }
});

const server = http.createServer(async (req, res) => {
  req.on('error', () => res.destroy());
  res.on('error', () => res.destroy());
  const isUpload = req.method === 'POST' && req.url?.split('?', 1)[0] === '/api/attachments/upload';
  try {
    if (stopping) fail(503, '正在关闭');
    const ctx = requestContext(req);
    const { pathname, url, admin, remote } = ctx;
    const post = req.method === 'POST';
    if (req.method === 'GET' && pathname === '/') {
      const token = url.searchParams.get('token');
      if (token && tunnel.verifyToken(token)) {
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Set-Cookie': pairingCookie(req, token) });
        return res.end();
      }
    }
    // Only literal allowlisted paths can select a file, even after URL normalization.
    const asset = req.method === 'GET' && req.url.split('?', 1)[0] === pathname && STATIC_FILES.get(pathname);
    if (asset) {
      const [file, contentType] = asset;
      const stream = fs.createReadStream(path.join(path.dirname(scriptPath), '..', file));
      stream.on('error', () => res.headersSent ? res.destroy() : sendJson(res, 500, { ok: false, error: '页面不可用' }));
      res.on('close', () => stream.destroy());
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', pathname.startsWith('/vendor/') || pathname.startsWith('/assets/') ? 'public, max-age=86400' : 'no-store');
      if (pathname === '/') {
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:");
      }
      return stream.pipe(res);
    }
    const pair = post && pathname === '/api/auth/pair';
    if (!pair && !admin && !remote) fail(401, '需要扫码或输入配对码后访问');
    if (!admin && (/^\/api\/(admin|tunnel|pairing)\//.test(pathname) ||
        ['/api/health', '/api/qr', '/api/qr.png'].includes(pathname))) fail(403, '仅允许桌面管理端操作');
    const checkCurrent = () => {
      if (!admin && ctx.version !== tunnel.tokenVersion) fail(401, '配对码已刷新');
      if (stopping) fail(503, '正在关闭');
    };
    const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (isUpload) {
      const sessionId = req.headers['x-session-id'];
      const generation = hub.generation;
      let aborted = false;
      let pendingId;
      res.on('close', () => {
        if (res.writableFinished) return;
        aborted = true;
        if (pendingId) {
          try { attachments.remove(pendingId, sessionId); } catch { /* Already claimed or released. */ }
        }
      });
      const checkUpload = () => {
        if (aborted || res.destroyed || req.aborted) fail(400, '上传已中断');
        checkCurrent();
        if (!sessionId || sessionId !== hub.sessionId || generation !== hub.generation || hub.transitioning) {
          fail(409, '会话已切换，请重新上传');
        }
      };
      checkUpload();
      if (contentType !== 'application/octet-stream') fail(415, '需要 application/octet-stream');
      let name;
      try { name = decodeURIComponent(req.headers['x-upload-name'] || ''); }
      catch { fail(400, '无效的文件名'); }
      const attachment = await attachments.upload(req, {
        name, sessionId, client: admin ? 'admin' : 'remote:' + req.socket.remoteAddress, checkCurrent: checkUpload,
      });
      if (aborted || res.destroyed || res.writableEnded || req.aborted) {
        attachments.remove(attachment.id, sessionId);
        return;
      }
      pendingId = attachment.id;
      return sendJson(res, 201, { ok: true, attachment });
    }
    if (post && contentType !== 'application/json') fail(415, '需要 application/json');
    const body = post ? await readJsonBody(req) : {};
    checkCurrent();
    if (post && pathname === '/api/attachments/remove') {
      attachments.remove(body.id, hub.sessionId);
      return sendJson(res, 200, { ok: true });
    }
    if (pair) {
      if (!tunnel.verifyToken(body.token)) fail(401, '配对码无效或已刷新');
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': pairingCookie(req, body.token) });
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, pid: process.pid, port: PORT, scriptPath });
    }
    if (req.method === 'GET' && (pathname === '/api/qr.png' || pathname === '/api/qr')) {
      const png = await tunnel.renderQrPngBuffer();
      if (pathname === '/api/qr') return sendJson(res, 200, { ok: true, dataUrl: 'data:image/png;base64,' + png.toString('base64') });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(png);
    }
    if (req.method === 'GET' && pathname === '/api/state') {
      discoverAgents(admin);
    } else if (!post) {
      fail(404, 'Not Found');
    } else if (pathname === '/api/admin/shutdown') {
      res.once('finish', shutdown);
      return sendJson(res, 200, { ok: true });
    } else if (pathname === '/api/agents/agy/connect') {
      await hub.connect(discoverAgents(true).agents.find(a => a.id === 'agy')?.path, body.cwd);
    } else if (pathname === '/api/agents/agy/disconnect') {
      await hub.disconnect();
    } else if (pathname === '/api/session/new') {
      await hub.newSession(body.cwd);
    } else if (pathname === '/api/session/load') {
      await hub.loadSession(body.sessionId, body.cwd, body.title);
    } else if (pathname === '/api/session/archive') {
      hub.archiveSession(body.sessionId, body.archived !== false);
    } else if (pathname === '/api/session/config') {
      await hub.setConfigOption(body.configId, body.value);
    } else if (pathname === '/api/session/approval-policy') {
      hub.setApprovalPolicy(body.policy);
    } else if (pathname === '/api/settings') {
      hub.setDefaultApprovalPolicy(body.defaultApprovalPolicy);
    } else if (pathname === '/api/projects/add') {
      if (body.switchNow && hub.status === 'connected') await hub.newSession(body.cwd);
      else hub.addProject(body.cwd);
    } else if (pathname === '/api/projects/remove') {
      hub.removeProject(body.cwd);
    } else if (pathname === '/api/chat/prompt') {
      hub.sendPrompt(body.text, body.sessionId, body.attachmentIds).catch(() => {}); // Runtime failures appear in the assistant message.
      return sendJson(res, 202, { ok: true, snapshot: admin ? buildDesktopSnapshot() : buildRemoteSnapshot() });
    } else if (pathname === '/api/chat/queue/remove') {
      if (!hub.removeQueuedPrompt(body.id)) fail(404, '排队消息已执行或不存在');
    } else if (pathname === '/api/chat/cancel') {
      await hub.cancelTurn(body.turnId);
    } else if (/^\/api\/permissions\/[^/]+$/.test(pathname)) {
      if (!hub.resolvePermission(pathname.split('/').pop(), body.optionId ?? null)) fail(404, '审批已失效');
    } else if (pathname === '/api/tunnel/devtunnel/start') {
      const provider = body.provider === 'github' ? 'github' : 'microsoft';
      await tunnel.startDevtunnel(discoverAgents(true).tunnelTools.devtunnel, { provider });
    } else if (pathname === '/api/tunnel/devtunnel/login') {
      const provider = body.provider === 'github' ? 'github' : 'microsoft';
      tunnel.loginDevtunnel(discoverAgents(true).tunnelTools.devtunnel, { provider, autoStartOnSuccess: Boolean(body.autoStart) });
    } else if (pathname === '/api/tunnel/devtunnel/logout') {
      await tunnel.logoutDevtunnel(discoverAgents(true).tunnelTools.devtunnel);
    } else if (pathname === '/api/tunnel/cloudflared') {
      tunnel.startCloudflared(discoverAgents(true).tunnelTools.cloudflared);
    } else if (pathname === '/api/tunnel/custom') {
      if ('command' in body || typeof body.url !== 'string') fail(400, '仅支持手动公网地址');
      tunnel.setManualUrl(body.url);
    } else if (pathname === '/api/tunnel/stop') {
      tunnel.stop();
    } else if (pathname === '/api/pairing/rotate') {
      tunnel.rotateToken();
    } else {
      fail(404, 'Not Found');
    }
    checkCurrent();
    return sendJson(res, 200, { ok: true, snapshot: admin ? buildDesktopSnapshot() : buildRemoteSnapshot() });
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const headers = isUpload && !req.complete ? { Connection: 'close' } : {};
    sendJson(res, err.status || 400, { ok: false, error: err.message, code: err.code, expiredIds: err.expiredIds }, headers);
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  try {
    const { pathname, admin, remote } = requestContext(req);
    if (stopping || pathname !== '/ws') fail(404, 'Not Found');
    if (!admin && !remote) fail(401, 'Unauthorized');
    wss.handleUpgrade(req, socket, head, ws => {
      const client = { ws, admin, alive: true };
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => { client.alive = true; });
      ws.on('close', () => {
        if (clients.delete(client)) broadcast('clients');
      });
      clients.add(client);
      broadcast('snapshot');
    });
  } catch (err) {
    socket.end('HTTP/1.1 ' + (err.status || 400) + ' Rejected\r\nConnection: close\r\n\r\n');
  }
});

const heartbeat = setInterval(() => {
  for (const client of clients) {
    const { ws } = client;
    if (!client.alive || ws.bufferedAmount > 2 * 1024 * 1024) { ws.terminate(); continue; }
    if (ws.readyState !== 1) continue;
    client.alive = false;
    ws.ping();
    ws.send('{"type":"heartbeat"}');
  }
}, 15_000);
heartbeat.unref();

function removeRuntime() {
  try {
    const current = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    if (current.pid === process.pid && current.adminToken === adminToken) fs.unlinkSync(runtimeFile);
  } catch {}
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  clearTimeout(broadcastTimer);
  server.close(() => process.exit(0));
  for (const { ws } of clients) ws.terminate();
  tunnel.stop();
  hub.cleanupRuntime(null);
  attachments.close();
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.on('error', err => {
  console.error('网关启动失败', err.code || err.message);
  process.exit(1);
});
server.listen(PORT, '0.0.0.0', () => {
  fs.mkdirSync(path.dirname(runtimeFile), { recursive: true });
  const tmp = runtimeFile + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, port: PORT, adminToken, scriptPath }),
      { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, runtimeFile);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    console.error('无法写入网关运行信息', err.code);
    process.exit(1);
  }
  process.once('exit', removeRuntime);
  console.log(`Agy Desk Server listening on http://127.0.0.1:${PORT}`);
});
