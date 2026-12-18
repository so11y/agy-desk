import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function isFile(candidate) {
  try { return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(); }
  catch { return false; }
}

function findInPath(cmdName, fallbackPaths = []) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext.toLowerCase());
      if (isFile(candidate)) {
        return candidate;
      }
      const candidateUpper = path.join(dir, cmdName + ext);
      if (candidateUpper !== candidate && isFile(candidateUpper)) {
        return candidateUpper;
      }
    }
  }

  for (const fb of fallbackPaths) {
    if (fb && isFile(fb)) {
      return fb;
    }
  }
  return null;
}

let cached;
let expires = 0;

export function discoverAgents(refresh = false) {
  if (!refresh && cached && Date.now() < expires) return cached;
  const localAppData = process.env.LOCALAPPDATA || '';
  const agyPath = findInPath('agy', [
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
  ]);
  const codexPath = findInPath('codex', []);
  const bundledDevtunnel = path.join(APP_ROOT, 'bin', process.platform === 'win32' ? 'devtunnel.exe' : 'devtunnel');
  const devtunnelPath = isFile(bundledDevtunnel) ? bundledDevtunnel : findInPath('devtunnel', []);
  const cloudflaredPath = findInPath('cloudflared', []);
  const frpcPath = findInPath('frpc', []);

  cached = {
    agents: [
      {
        id: 'agy',
        name: 'Antigravity',
        cli: 'agy',
        protocol: 'ACP v1',
        found: Boolean(agyPath),
        path: agyPath,
        enabled: true,
        disabledReason: null,
      },
      {
        id: 'codex',
        name: 'Codex',
        cli: 'codex',
        protocol: 'App Server',
        found: Boolean(codexPath),
        path: codexPath,
        enabled: false,
        disabledReason: '暂未启用（后续接入）',
      },
    ],
    tunnelTools: {
      devtunnel: process.platform !== 'win32' || /\.exe$/i.test(devtunnelPath || '') ? devtunnelPath : null,
      cloudflared: process.platform !== 'win32' || /\.exe$/i.test(cloudflaredPath || '') ? cloudflaredPath : null,
      frpc: frpcPath,
    },
  };
  expires = Date.now() + 15_000;
  return cached;
}

// Gateway credentials must never be inherited by the agent or tunnel.
export function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^AGY_DESK_(ADMIN_TOKEN|RUNTIME_FILE)$/i.test(key)));
}
