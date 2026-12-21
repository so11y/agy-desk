import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { useGateway } from '../src/chat/stores/gatewayStore';
import type { AgentState, Attachment, Snapshot } from '../src/chat/types/gateway';

export function snapshot(revision = 1, overrides: Partial<AgentState> = {}): Snapshot {
  return {
    instanceId: 'server', revision, agents: [], clients: { total: 1, remote: 1 },
    tunnel: { mode: 'local', status: 'ready' },
    agy: {
      status: 'connected', sessionId: 'session', sessionTitle: '新对话', cwd: 'E:/project',
      error: null, tier: null, account: null, activeTurnId: null,
      promptCapabilities: { image: true, audio: true, embeddedContext: true },
      configOptions: [], messages: [], approvalPolicy: 'ask', defaultApprovalPolicy: 'ask',
      queuedPrompts: [], projects: [], sessions: [], archivedSessions: [], pendingPermissions: [],
      ...overrides,
    },
  };
}

export function publish(next: Snapshot) {
  act(() => useGateway.getState().accept(next));
}

export const photo = new File(['photo'], '截图.png', { type: 'image/png' });
export const attachment: Attachment = { id: 'abc', name: photo.name, mimeType: photo.type, kind: 'image', size: photo.size };

export class Upload {
  upload: { onprogress?: (e: object) => void } = {};
  headers: Record<string, string> = {};
  file!: File;
  status = 0;
  response: unknown = null;
  aborted = false;
  onabort!: () => void;
  onloadend!: () => void;
  ontimeout!: () => void;
  open = vi.fn();
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(file: File) { this.file = file; }
  abort() { this.aborted = true; this.onabort(); this.onloadend(); }
  progress(loaded: number) { act(() => this.upload.onprogress?.({ lengthComputable: true, loaded, total: 100 })); }
  reply(status: number, id?: string, kind?: string) {
    this.status = status;
    this.response = id ? { attachment: { id, kind } } : null;
    act(() => this.onloadend());
  }
}

export class Socket {
  static OPEN = 1;
  readyState = 1;
  onclose!: (e: { code: number }) => void;
  onmessage!: (e: { data: string }) => void;
  close = vi.fn();
  revoke() { act(() => this.onclose({ code: 4001 })); }
  sendSnapshot(next: Snapshot) { act(() => this.onmessage({ data: JSON.stringify({ snapshot: next }) })); }
}

interface Request {
  path: string;
  signal: AbortSignal;
  body: unknown;
  reply(data: object, status?: number): Promise<void>;
}

export function mockTransport() {
  const uploads: Upload[] = [];
  const sockets: Socket[] = [];
  const requests: Request[] = [];
  vi.stubGlobal('XMLHttpRequest', class extends Upload {
    constructor() { super(); uploads.push(this); }
  });
  vi.stubGlobal('WebSocket', class extends Socket {
    constructor() { super(); sockets.push(this); }
  });
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => new Promise(resolve => {
    requests.push({
      path, signal: init.signal!, body: init.body ? JSON.parse(String(init.body)) : undefined,
      async reply(data, status = 200) {
        await act(async () => {
          resolve({ status, ok: status >= 200 && status < 300, json: async () => data });
        });
      },
    });
  }));
  return { uploads, requests, sockets };
}
