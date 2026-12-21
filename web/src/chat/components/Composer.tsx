import { useEffect, useLayoutEffect, useRef } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import { action } from '../api/client';
import { useLayoutRule } from '../hooks/useVisualViewport';
import { hasFailed, useComposer } from '../stores/composerStore';
import { useGateway } from '../stores/gatewayStore';
import { connected } from '../types/gateway';
import { ApprovalMenu } from './ApprovalMenu';
import { AttachButton, AttachmentTray, DropOverlay } from './AttachmentTray';
import { ModelTrigger } from './ModelSheet';
import { QueueTray } from './QueueTray';
import { WorkspaceBar } from './WorkspaceBar';

function PromptInput({ allowFiles }: { allowFiles: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const text = useComposer(s => s.text);
  const prompt = useLayoutRule('#promptInput');
  useLayoutEffect(() => {
    const el = input.current!;
    prompt.height = 'auto';
    prompt.height = Math.min(el.scrollHeight, 120) + 'px';
  }, [text, prompt]);

  useEffect(() => {
    const el = input.current!;
    const events = new AbortController();
    const options = { signal: events.signal };
    let composing = false;
    let shiftEnter = false;
    el.addEventListener('compositionstart', () => { composing = true; }, options);
    el.addEventListener('compositionend', () => { composing = false; }, options);
    el.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      shiftEnter = e.shiftKey;
      if (shiftEnter || composing || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (!e.repeat) useComposer.getState().requestSend();
    }, options);
    el.addEventListener('keyup', () => { shiftEnter = false; }, options);
    el.addEventListener('blur', () => { shiftEnter = composing = false; }, options);
    // Some soft keyboards only dispatch beforeinput. Leave Shift+Enter and IME edits alone.
    el.addEventListener('beforeinput', e => {
      if (!e.cancelable || composing || shiftEnter || e.isComposing ||
          (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph')) return;
      e.preventDefault();
      useComposer.getState().requestSend();
    }, options);
    return () => events.abort();
  }, []);

  return <textarea ref={input} id="promptInput" rows={1} aria-label="消息" placeholder="输入任何问题..."
    enterKeyHint="send" value={text} onChange={e => useComposer.getState().setText(e.target.value)}
    onPaste={e => {
      if (!allowFiles || !e.clipboardData.files?.length) return;
      if (!e.clipboardData.getData('text/plain')) e.preventDefault();
      useComposer.getState().addFiles(Array.from(e.clipboardData.files));
    }} />;
}

export function Composer() {
  const online = useGateway(s => s.online);
  const status = useGateway(s => s.snapshot?.agy.status);
  const turnId = useGateway(s => s.snapshot?.agy.activeTurnId);
  const sessionId = useGateway(s => s.snapshot?.agy.sessionId);
  const started = useGateway(s => (s.snapshot?.agy.messages.length ?? 0) > 0);
  const hasText = useComposer(s => !!s.text.trim());
  const count = useComposer(s => s.drafts.length);
  const failed = useComposer(s => s.drafts.some(hasFailed));
  const submitting = useComposer(s => !!s.submitting);
  const pending = useComposer(s => s.pendingSend);
  const enabled = online && connected(status) && !!sessionId && !submitting;
  const allowFiles = enabled && count < 20;
  const label = status === 'busy' ? '加入排队' : '发送';
  return <>
    <footer className="composer-shell">
      <QueueTray />
      <div className="composer-frame">
        {!started && <WorkspaceBar />}
        <div className="composer-card">
          <AttachmentTray />
          {pending && <div className="pending-send flex items-center justify-between" role="status">
            上传完成后将自动发送…
            <button onClick={useComposer.getState().cancelPending}>取消自动发送</button>
          </div>}
          <PromptInput allowFiles={allowFiles} />
          <div className="composer-bar">
            <div className="composer-left">
              <AttachButton disabled={!allowFiles} />
              <ModelTrigger />
            </div>
            <div className="composer-right">
              <ApprovalMenu />
              {status === 'busy' && <button className="stop-circle" id="stopBtn"
                disabled={!online} title="停止当前回复" aria-label="停止当前回复"
                onClick={() => {
                  useComposer.getState().cancelPending();
                  void action('/api/chat/cancel', { turnId });
                }}>
                <Square size={13} fill="currentColor" />
              </button>}
              <button className="send-circle" id="sendBtn" title={label} aria-label={label}
                disabled={!enabled || failed || (!count && !hasText) || !!pending}
                onClick={useComposer.getState().requestSend}><ArrowUp size={20} strokeWidth={2.3} /></button>
            </div>
          </div>
        </div>
      </div>
    </footer>
    <DropOverlay disabled={!allowFiles} />
  </>;
}
