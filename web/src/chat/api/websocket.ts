import { useGateway } from '../stores/gatewayStore';
import type { Snapshot } from '../types/gateway';
import { api } from './client';

export function startGateway() {
  const state = useGateway.getState;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;
  let retryRequested = false;
  let lastActivity = 0;
  const stopped = () => options.signal.aborted || state().authRequired;

  function retire() {
    const previous = socket;
    socket = null;
    previous?.close();
    clearTimeout(timer);
  }

  function retry(delay = 2000) {
    clearTimeout(timer);
    if (!stopped()) timer = setTimeout(() => sync(true), delay);
  }

  function open(force: boolean) {
    if (!force && socket && socket.readyState <= WebSocket.OPEN) return;
    retire();
    const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const ws = socket = new WebSocket(protocol + location.host + '/ws');
    lastActivity = Date.now();
    ws.onopen = () => {
      if (ws !== socket) return;
      lastActivity = Date.now();
      state().setOnline(true);
    };
    ws.onmessage = event => {
      if (ws !== socket) return;
      lastActivity = Date.now();
      let message: { snapshot?: Snapshot };
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.snapshot) {
        state().setOnline(true);
        state().accept(message.snapshot);
      }
    };
    ws.onerror = () => { if (ws === socket) ws.close(); };
    ws.onclose = event => {
      if (ws !== socket) return;
      socket = null;
      state().setOnline(false);
      if (event.code === 4001) state().requirePairing();
      else retry();
    };
  }

  async function sync(force = false) {
    if (stopped()) return;
    if (checking) {
      retryRequested ||= force;
      return;
    }
    checking = true;
    clearTimeout(timer);
    const previousInstance = state().snapshot?.instanceId;
    try {
      const result = await api('/api/state');
      if (stopped() || !result) return;
      if (!result.snapshot) throw new Error('缺少网关状态');
      const current = state().snapshot;
      state().setOnline(true);
      if (previousInstance === current?.instanceId || current?.instanceId === result.snapshot.instanceId) {
        if (current && current.instanceId !== result.snapshot.instanceId) retire();
        state().accept(result.snapshot);
      }
      open(force || Date.now() - lastActivity > 40000);
    } catch {
      if (!stopped()) {
        state().setOnline(false);
        retry(2500);
      }
    } finally {
      checking = false;
      if (retryRequested) {
        retryRequested = false;
        void sync(true);
      }
    }
  }

  const unsubscribe = useGateway.subscribe((next, prev) => {
    if (next.authRequired !== prev.authRequired) {
      if (next.authRequired) retire();
      else void sync(true);
    }
  });
  const heartbeat = setInterval(() => {
    if (document.visibilityState === 'visible' && socket && Date.now() - lastActivity > 40000) {
      retire();
      void sync(true);
    }
  }, 10000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void sync(true);
  }, options);
  window.addEventListener('pageshow', e => void sync(e.persisted), options);
  window.addEventListener('focus', () => void sync(), options);
  window.addEventListener('online', () => void sync(true), options);
  window.addEventListener('offline', () => state().setOnline(false), options);
  void sync(true);
  return () => {
    listeners.abort();
    unsubscribe();
    clearInterval(heartbeat);
    retire();
  };
}
