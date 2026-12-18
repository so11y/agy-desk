import fs from 'node:fs';
import path from 'node:path';

function findInPath(cmdName, fallbackPaths = []) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext.toLowerCase());
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
      const candidateUpper = path.join(dir, cmdName + ext);
      if (fs.existsSync(candidateUpper) && fs.statSync(candidateUpper).isFile()) {
        return candidateUpper;
      }
    }
  }

  for (const fb of fallbackPaths) {
    if (fb && fs.existsSync(fb) && fs.statSync(fb).isFile()) {
      return fb;
    }
  }
  return null;
}

export function discoverAgents() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const agyPath = findInPath('agy', [
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
  ]);
  const codexPath = findInPath('codex', []);
  const cloudflaredPath = findInPath('cloudflared', []);
  const frpcPath = findInPath('frpc', []);

  return {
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
      cloudflared: cloudflaredPath,
      frpc: frpcPath,
    },
  };
}
