import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { discoverAgents } from './discovery.mjs';
import { AgyAcpHub } from './acp-hub.mjs';
import { TunnelManager } from './tunnel.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML = path.join(__dirname, '..', 'public', 'index.html');

const PORT = Number(process.env.AGY_DESK_PORT || 3188);
const DEFAULT_CWD = process.env.AGY_DESK_CWD || os.homedir();

const hub = new AgyAcpHub({ defaultCwd: DEFAULT_CWD });
const tunnel = new TunnelManager({ port: PORT });

function isLoopbackAddress(remoteAddress) {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractRequestToken(req, urlObj) {
  const queryToken = urlObj.searchParams.get('token');
  if (queryToken) return queryToken;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.agy_desk_token) return cookies.agy_desk_token;
  return null;
}

function isAuthorized(req, urlObj) {
  const forwarded = Boolean(req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']);
  if (!forwarded && isLoopbackAddress(req.socket.remoteAddress)) {
    return true;
  }
  const token = extractRequestToken(req, urlObj);
  return tunnel.verifyToken(token);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

const clients = new Set(); // { ws, isRemote }

function buildFullSnapshot() {
  const discovered = discoverAgents();
  let remoteCount = 0;
  for (const c of clients) {
    if (c.isRemote && c.ws.readyState === 1) remoteCount += 1;
  }
  return {
    agents: discovered.agents,
    tunnelTools: discovered.tunnelTools,
    agy: hub.snapshot(),
    tunnel: tunnel.snapshot(),
    clients: {
      total: clients.size,
      remote: remoteCount,
    },
  };
}

function broadcastSnapshot(eventType = 'state') {
  const payload = JSON.stringify({
    type: eventType,
    snapshot: buildFullSnapshot(),
  });
  for (const client of clients) {
    if (client.ws.readyState === 1) {
      client.ws.send(payload);
    }
  }
}

hub.on('change', ({ type }) => broadcastSnapshot(type));
tunnel.on('change', () => broadcastSnapshot('tunnel'));
tunnel.on('token_rotated', () => {
  for (const client of Array.from(clients)) {
    if (client.isRemote) {
      try { client.ws.close(4001, 'Token rotated'); } catch {}
      clients.delete(client);
    }
  }
  broadcastSnapshot('token_rotated');
});

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = urlObj.pathname;

  // Serve main mobile/web UI; if ?token= is valid, set HttpOnly session cookie and redirect to clean URL
  if (req.method === 'GET' && pathname === '/') {
    const qToken = urlObj.searchParams.get('token');
    if (qToken && tunnel.verifyToken(qToken)) {
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `agy_desk_token=${encodeURIComponent(qToken)}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(PUBLIC_HTML).pipe(res);
    return;
  }

  // Pairing login endpoint for manual token entry on phone
  if (req.method === 'POST' && pathname === '/api/auth/pair') {
    try {
      const body = await readJsonBody(req);
      if (!tunnel.verifyToken(body.token)) {
        return sendJson(res, 401, { ok: false, error: '配对码无效或已刷新' });
      }
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': `agy_desk_token=${encodeURIComponent(body.token)}; Path=/; HttpOnly; SameSite=Lax` },
      );
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Auth gate for all other /api/* endpoints
  if (!isAuthorized(req, urlObj)) {
    return sendJson(res, 401, { ok: false, error: '需要扫码或输入配对码后访问' });
  }

  try {
    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'GET' && pathname === '/api/qr.png') {
      const png = await tunnel.renderQrPngBuffer();
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
      });
      res.end(png);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/agents/agy/connect') {
      const body = await readJsonBody(req);
      const { agents } = discoverAgents();
      const agy = agents.find((a) => a.id === 'agy');
      await hub.connect(agy?.path, body.cwd);
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/agents/agy/disconnect') {
      await hub.disconnect();
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/session/new') {
      const body = await readJsonBody(req);
      await hub.newSession(body.cwd);
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/session/load') {
      const body = await readJsonBody(req);
      await hub.loadSession(body.sessionId, body.cwd, body.title);
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/session/config') {
      const body = await readJsonBody(req);
      await hub.setConfigOption(body.configId, body.value);
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/projects/add') {
      const body = await readJsonBody(req);
      const added = hub.addProject(body.cwd);
      if (body.switchNow && hub.status === 'connected') {
        await hub.newSession(added);
      }
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/projects/remove') {
      const body = await readJsonBody(req);
      hub.removeProject(body.cwd);
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/chat/prompt') {
      const body = await readJsonBody(req);
      // Kick off asynchronously so HTTP responds immediately while WS streams updates
      hub.sendPrompt(body.text).catch((err) => {
        console.error('[prompt error]', err.message);
      });
      return sendJson(res, 202, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/chat/cancel') {
      await hub.cancelTurn();
      return sendJson(res, 200, { ok: true });
    }

    const permMatch = pathname.match(/^\/api\/permissions\/([^/]+)$/);
    if (req.method === 'POST' && permMatch) {
      const body = await readJsonBody(req);
      const ok = hub.resolvePermission(decodeURIComponent(permMatch[1]), body.optionId ?? null);
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    if (req.method === 'POST' && pathname === '/api/tunnel/cloudflared') {
      const { tunnelTools } = discoverAgents();
      tunnel.startCloudflared(tunnelTools.cloudflared);
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/tunnel/custom') {
      const body = await readJsonBody(req);
      if (body.command && body.command.trim()) {
        tunnel.startCustomCommand(body.command, body.url);
      } else {
        tunnel.setManualUrl(body.url);
      }
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/tunnel/stop') {
      tunnel.stop();
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/pairing/rotate') {
      tunnel.rotateToken();
      return sendJson(res, 200, { ok: true, snapshot: buildFullSnapshot() });
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (urlObj.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  if (!isAuthorized(req, urlObj)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const forwarded = Boolean(req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']);
  const isRemote = forwarded || !isLoopbackAddress(req.socket.remoteAddress);

  wss.handleUpgrade(req, socket, head, (ws) => {
    const client = { ws, isRemote };
    clients.add(client);
    ws.send(JSON.stringify({ type: 'snapshot', snapshot: buildFullSnapshot() }));
    broadcastSnapshot('clients');

    ws.on('close', () => {
      clients.delete(client);
      broadcastSnapshot('clients');
    });
  });
});

process.on('SIGINT', async () => {
  tunnel.stop();
  await hub.disconnect();
  process.exit(0);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Agy Desk Server listening on http://127.0.0.1:${PORT}`);
  console.log(`LAN pairing URL: ${tunnel.getLanPairingUrl()}`);
});
