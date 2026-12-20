import { create } from 'zustand';
import { action, api, ApiError } from '../api/client';
import { upload, type UploadEvent } from '../api/uploads';
import { connected, type Attachment, type PromptCapabilities } from '../types/gateway';
import { reportError, useGateway } from './gatewayStore';

const MiB = 1024 * 1024;
const active = new Map<number, XMLHttpRequest>();
let nextKey = 0;

export interface Draft {
  key: number;
  file: File;
  preview?: string;
  state: 'waiting' | 'uploading' | 'processing' | 'ready' | 'failed' | 'expired';
  progress: number;
  attachment?: Attachment;
  error?: string;
}
interface Intent {
  instanceId: string;
  sessionId: string;
  text: string;
  draftKeys: number[];
}
interface Composer {
  text: string;
  drafts: Draft[];
  pendingSend: Intent | null;
  submitting: boolean;
  sentCount: number;
  setText(text: string): void;
  addFiles(files: File[]): void;
  remove(key: number): void;
  retry(key: number): void;
  cancelPending(): void;
  requestSend(): void;
}

function currentSession() {
  const { snapshot, authRequired, online } = useGateway.getState();
  if (!online || authRequired || !snapshot?.agy.sessionId || !connected(snapshot.agy.status)) return;
  return { instanceId: snapshot.instanceId, sessionId: snapshot.agy.sessionId };
}

function release(draft: Draft) {
  const request = active.get(draft.key);
  active.delete(draft.key);
  request?.abort();
  if (draft.preview) URL.revokeObjectURL(draft.preview);
}

export function hasFailed(draft: Draft) {
  return draft.state === 'failed' || draft.state === 'expired';
}

function exceedsMediaLimit(drafts: Draft[], capabilities?: PromptCapabilities) {
  // The server sniffs bytes. Prefer its classification once it is available.
  const bytes = drafts.reduce((sum, { file, attachment }) => {
    const kind = attachment?.kind ?? file.type.split('/')[0];
    const native = (kind === 'image' && capabilities?.image) || (kind === 'audio' && capabilities?.audio);
    return sum + (native ? file.size : 0);
  }, 0);
  return bytes > 8 * MiB;
}

export const useComposer = create<Composer>((set, get) => ({
  text: '', drafts: [], pendingSend: null, submitting: false, sentCount: 0,
  setText(text) { set({ text, pendingSend: null }); },
  cancelPending() { set({ pendingSend: null }); },
  addFiles(files) {
    if (!files.length || get().submitting || !currentSession()) return;
    const drafts = get().drafts.slice();
    let total = drafts.reduce((sum, draft) => sum + draft.file.size, 0);
    for (const file of files) {
      if (drafts.length >= 5) { reportError('每条消息最多 5 个附件'); break; }
      if (file.size > 10 * MiB) { reportError('单个附件不能超过 10 MiB'); continue; }
      if (total + file.size > 20 * MiB) { reportError('附件总大小不能超过 20 MiB'); continue; }
      total += file.size;
      drafts.push({
        key: ++nextKey, file, state: 'waiting', progress: 0,
        preview: /^image\/(png|jpeg|webp|gif)$/.test(file.type) ? URL.createObjectURL(file) : undefined,
      });
    }
    set({ drafts, pendingSend: null });
    pumpUploads();
  },
  remove(key) {
    const draft = get().drafts.find(d => d.key === key);
    if (!draft || get().submitting) return;
    set({ drafts: get().drafts.filter(d => d !== draft), pendingSend: null });
    release(draft);
    if (draft.attachment) void action('/api/attachments/remove', { id: draft.attachment.id });
    pumpUploads();
  },
  retry(key) {
    if (!currentSession() || get().submitting) return;
    const draft = get().drafts.find(d => d.key === key);
    if (!draft || !hasFailed(draft)) return;
    updateDraft(key, { state: 'waiting', progress: 0 });
    pumpUploads();
  },
  requestSend() {
    const session = currentSession();
    const { drafts, submitting, text, pendingSend } = get();
    if (!session || submitting || (!text.trim() && !drafts.length)) return;
    if (drafts.some(hasFailed)) {
      reportError('请重试或移除失败、过期的附件');
      return;
    }
    if (exceedsMediaLimit(drafts, useGateway.getState().snapshot?.agy.promptCapabilities)) {
      set({ pendingSend: null });
      reportError('图片和音频合计不能超过 8 MiB，请压缩或移除附件');
      return;
    }
    const intent = { ...session, text, draftKeys: drafts.map(d => d.key) };
    if (pendingSend && (pendingSend.instanceId !== session.instanceId ||
        pendingSend.sessionId !== session.sessionId || pendingSend.text !== text ||
        pendingSend.draftKeys.length !== drafts.length ||
        drafts.some((d, i) => d.key !== pendingSend.draftKeys[i]))) {
      set({ pendingSend: null });
      return;
    }
    if (drafts.some(d => d.state !== 'ready' || !d.attachment)) {
      if (!pendingSend) set({ pendingSend: intent });
      return;
    }
    set({ submitting: true, pendingSend: null });
    void submit(intent, drafts);
  },
}));

function updateDraft(key: number, patch: Partial<Draft>) {
  useComposer.setState(({ drafts }) => ({
    drafts: drafts.map(d => d.key === key ? { ...d, ...patch } : d),
  }));
}

function uploadChanged(key: number, xhr: XMLHttpRequest, event: UploadEvent) {
  if (active.get(key) !== xhr) return;
  if (event.state === 'uploading' || event.state === 'processing') {
    updateDraft(key, event);
    return;
  }
  active.delete(key);
  if (event.state === 'unauthorized') return useGateway.getState().requirePairing();
  const composer = useComposer.getState();
  if (event.state === 'ready') {
    const priorError = composer.drafts.find(d => d.key === key)?.error;
    updateDraft(key, { ...event, error: undefined });
    const gateway = useGateway.getState();
    if (priorError && gateway.localError === priorError && !composer.drafts.some(hasFailed)) {
      gateway.setError('');
    }
    if (composer.pendingSend) useComposer.getState().requestSend();
  } else {
    const error = event.state === 'failed' ? event.error : '上传已中断';
    composer.cancelPending();
    updateDraft(key, { state: 'failed', error });
    reportError(error);
  }
  pumpUploads();
}

function pumpUploads() {
  const session = currentSession();
  if (!session) return;
  while (active.size < 2) {
    const draft = useComposer.getState().drafts.find(d => d.state === 'waiting');
    if (!draft) break;
    const xhr = new XMLHttpRequest();
    active.set(draft.key, xhr);
    updateDraft(draft.key, { state: 'uploading' });
    upload(xhr, draft.file, session.sessionId, event => uploadChanged(draft.key, xhr, event));
  }
}

async function submit(intent: Intent, files: Draft[]) {
  const sameSession = () => {
    const snapshot = useGateway.getState().snapshot;
    return snapshot?.instanceId === intent.instanceId && snapshot.agy.sessionId === intent.sessionId;
  };
  try {
    const result = await api('/api/chat/prompt', {
      text: intent.text.trim(), sessionId: intent.sessionId,
      ...(files.length ? { attachmentIds: files.map(d => d.attachment!.id) } : {}),
    });
    if (!result || !sameSession()) return;
    files.forEach(release);
    useComposer.setState(s => ({
      drafts: [], text: s.text === intent.text ? '' : s.text, sentCount: s.sentCount + 1,
    }));
    useGateway.getState().setError('');
  } catch (error) {
    if (!sameSession()) return;
    if (error instanceof ApiError && error.code === 'ATTACHMENT_EXPIRED') {
      for (const file of files) {
        if (error.expiredIds?.length && !error.expiredIds.includes(file.attachment!.id)) continue;
        updateDraft(file.key, { state: 'expired', attachment: undefined });
      }
    }
    reportError(error);
  } finally {
    useComposer.setState({ submitting: false });
  }
}

// Invalidate the intent synchronously, before a late XHR can dispatch a prompt.
useGateway.subscribe((next, prev) => {
  if (next.authGen !== prev.authGen || next.snapshot?.instanceId !== prev.snapshot?.instanceId ||
      next.snapshot?.agy.sessionId !== prev.snapshot?.agy.sessionId) {
    const { drafts } = useComposer.getState();
    useComposer.setState({ drafts: [], pendingSend: null });
    drafts.forEach(release);
  } else if (!currentSession()) {
    if (useComposer.getState().pendingSend) useComposer.getState().cancelPending();
  } else if (!prev.online || !connected(prev.snapshot?.agy.status)) {
    pumpUploads();
  }
});
