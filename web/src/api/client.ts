import { reportError, useGateway } from '../stores/gatewayStore';
import type { Snapshot } from '../types/gateway';

interface ResponseData {
  ok?: boolean;
  snapshot?: Snapshot;
  code?: string;
  error?: string;
  expiredIds?: string[];
}

export class ApiError extends Error {
  constructor(message: string, readonly code?: string, readonly expiredIds?: string[]) {
    super(message);
  }
}

const pending = new Set<AbortController>();
useGateway.subscribe((current, previous) => {
  if (current.authGen !== previous.authGen) for (const request of pending) request.abort();
});

export async function api(path: string, body?: object): Promise<ResponseData | undefined> {
  const { authGen } = useGateway.getState();
  const current = () => authGen === useGateway.getState().authGen;
  const controller = new AbortController();
  pending.add(controller);
  const timer = setTimeout(() => controller.abort(), path === '/api/state' ? 8000 : 65000);
  try {
    const res = await fetch(path, {
      signal: controller.signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!current()) return;
    if (res.status === 401 && path !== '/api/auth/pair') {
      useGateway.getState().requirePairing();
      return;
    }
    const data: ResponseData = await res.json();
    if (!current()) return;
    if (!res.ok || data.ok === false) {
      throw new ApiError(data.error || '请求失败 (' + res.status + ')', data.code, data.expiredIds);
    }
    const gateway = useGateway.getState();
    if (path !== '/api/state' && data.snapshot && gateway.snapshot?.instanceId === data.snapshot.instanceId) {
      gateway.accept(data.snapshot);
    }
    return data;
  } catch (error) {
    if (current()) throw controller.signal.aborted ? new Error('请求超时，请检查连接和消息状态') : error;
  } finally {
    clearTimeout(timer);
    pending.delete(controller);
  }
}

export async function action(path: string, body: object = {}) {
  try {
    return Boolean(await api(path, body));
  } catch (error) {
    reportError(error);
    return false;
  }
}
