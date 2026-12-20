import { create } from 'zustand';
import type { Snapshot } from '../types/gateway';

// Snapshots contain JSON only. Match reordered history by id and reuse every
// unchanged subtree, including completed blocks inside a streaming message.
function share(previous: unknown, next: unknown): unknown {
  if (previous === next || !previous || !next ||
      typeof previous !== 'object' || typeof next !== 'object') return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(previous)) return next;
    const byId = new Map<string, unknown>();
    if (next.some((item, i) => item?.id && item.id !== previous[i]?.id)) {
      for (const item of previous) if (item?.id) byId.set(item.id, item);
    }
    let same = previous.length === next.length;
    const merged = next.map((item, i) => {
      const value = share(byId.get(item?.id) ?? previous[i], item);
      if (value !== previous[i]) same = false;
      return value;
    });
    return same ? previous : merged;
  }
  if (Array.isArray(previous)) return next;
  const old = previous as Record<string, unknown>;
  const entries = Object.entries(next);
  let same = entries.length === Object.keys(old).length;
  const merged = entries.map(([key, item]) => {
    const value = share(old[key], item);
    if (value !== old[key]) same = false;
    return [key, value];
  });
  return same ? previous : Object.fromEntries(merged);
}

interface Gateway {
  snapshot: Snapshot | null;
  online: boolean;
  authRequired: boolean;
  authGen: number;
  localError: string;
  accept(next: Snapshot): void;
  setOnline(online: boolean): void;
  requirePairing(): void;
  paired(): void;
  setError(message: string): void;
}

export const useGateway = create<Gateway>((set, get) => ({
  snapshot: null, online: true, authRequired: false, authGen: 0, localError: '',
  accept(next) {
    const { snapshot, authRequired } = get();
    if (authRequired) return;
    if (snapshot?.instanceId === next.instanceId) {
      if (snapshot.revision >= next.revision) return;
      next = { ...next, agy: share(snapshot.agy, next.agy) as Snapshot['agy'] };
    }
    set({ snapshot: next });
  },
  setOnline(online) { if (online !== get().online) set({ online }); },
  requirePairing() {
    if (!get().authRequired) set({
      snapshot: null, authRequired: true, authGen: get().authGen + 1, localError: '',
    });
  },
  paired() { set({ authRequired: false, authGen: get().authGen + 1 }); },
  setError(localError) { set({ localError }); },
}));

export function reportError(error: unknown) {
  useGateway.getState().setError(error instanceof Error ? error.message : String(error));
}
