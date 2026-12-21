import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, Copy } from 'lucide-react';
import { action } from '../api/client';
import { copyTextReliable } from '../../shared/clipboard';
import { completedMarkdown, isMediaUrl, renderMarkdown } from '../lib/markdown';
import { formatTime } from '../lib/time';
import { useComposer } from '../stores/composerStore';
import { reportError, useGateway } from '../stores/gatewayStore';
import { connected, type Block, type Message, type TextBlock } from '../types/gateway';
import { ImageLightbox, Thumbnail, type Preview } from './ImageLightbox';
import { StepBlock } from './StepBlock';

type Follow = () => void;
const Clock = createContext(0);

function Timestamp({ createdAt }: { createdAt: number }) {
  const now = useContext(Clock);
  return <time>{formatTime(createdAt, now)}</time>;
}

function Markdown({ block, streaming, follow }: { block: TextBlock; streaming: boolean; follow: Follow }) {
  const latest = useRef(block.text);
  const [sample, setSample] = useState(block.text);
  useLayoutEffect(() => { latest.current = block.text; }, [block.text]);
  useEffect(() => {
    if (!streaming) return;
    const timer = setInterval(() => setSample(latest.current), 100);
    return () => clearInterval(timer);
  }, [streaming]);
  // Completion bypasses the sampling interval, even if the last token arrived this frame.
  const complete = streaming ? null : block;
  const html = useMemo(() => ({ __html: complete ? completedMarkdown(complete) : renderMarkdown(sample, block.media) }),
    [complete, sample, block.media]);
  useLayoutEffect(follow, [html, follow]);
  return <div className="msg-body" dangerouslySetInnerHTML={html} />;
}

const MessageBlock = memo(function MessageBlock({ block, streaming, follow }:
  { block: Block; streaming: boolean; follow: Follow }) {
  return block.type === 'text' ? <Markdown block={block} streaming={streaming} follow={follow} />
    : block.type === 'image' ? <Thumbnail {...block} />
    : <StepBlock block={block} streaming={streaming} />;
});

const reasons: Record<string, string> = {
  cancelled: '已停止', refusal: '模型拒绝继续', max_tokens: '已达回复长度上限', max_turn_requests: '已达本轮请求上限',
};

function AssistantBody({ message, follow }: { message: Message; follow: Follow }) {
  const { blocks, text, error, streaming, stopReason, truncated } = message;
  const stopped = !streaming && stopReason && stopReason !== 'end_turn';
  const status = [truncated && '内容过长，预览已截断', stopped && (reasons[stopReason] || '回复已中止')].filter(Boolean).join(' · ');
  const content: Block[] = blocks.length || !text ? blocks : [{ id: 'legacy-' + message.id, type: 'text', text }];
  return <>
    <div className="msg-blocks">
      {content.map((block, i) => <MessageBlock key={block.id} block={block} follow={follow}
        streaming={!!streaming && (block.type !== 'text' || i === content.length - 1)} />)}
    </div>
    {streaming && content.at(-1)?.type !== 'text' &&
      <div className="working-line"><span className="shimmer-text">Working</span></div>}
    {error ? <div className="inline-error">错误：{error}</div> :
      status && <div className={truncated ? 'inline-error' : 'muted msg-meta'}>{status}</div>}
  </>;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button className={'mini-action' + (copied ? ' copied' : '')} title="复制" aria-label="复制"
    onClick={async () => {
      try { await copyTextReliable(text); setCopied(true); } catch { reportError('复制失败'); }
    }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>;
}

const MessageRow = memo(function MessageRow({ message, follow }: { message: Message; follow: Follow }) {
  const user = message.role === 'user';
  const copy = message.text ? <CopyButton text={message.text} /> : null;
  return <article className={'msg ' + message.role}>
    {user ? <>
      {!!message.attachments?.length && <div className="message-attachments">
        {message.attachments.map(a => a.kind === 'image' && isMediaUrl(a.previewUrl)
          ? <Thumbnail key={a.id} url={a.previewUrl} name={a.name} />
          : <span key={a.id} title={a.name}>{a.name}</span>)}
      </div>}
      {message.text && <div className="msg-bubble">{message.text}</div>}
    </> : <div className="msg-bubble"><AssistantBody message={message} follow={follow} /></div>}
    {!message.streaming && <div className="msg-meta">
      {!user && copy}<Timestamp createdAt={message.createdAt} />{user && copy}
    </div>}
  </article>;
});

function Welcome() {
  const status = useGateway(s => s.snapshot?.agy.status);
  const sessionId = useGateway(s => s.snapshot?.agy.sessionId);
  const cwd = useGateway(s => s.snapshot?.agy.cwd || '');
  const online = useGateway(s => s.online);
  return <div className="empty-state">
    {connected(status) ? sessionId ? <>
      <h2>你好，Antigravity 已就绪</h2><p>点击下方模型可随时切换 Gemini / Claude 与思考强度。</p>
    </> : <>
      <h2>当前会话已删除</h2><p>选择工作区或点击下方按钮开启新对话。</p>
      <button className="primary" disabled={!online || status !== 'connected'}
        onClick={() => void action('/api/session/new', { cwd })}>新建对话</button>
    </> : <>
      <h2>连接本机 Antigravity</h2><p>点击下方按钮建立 ACP 会话。</p>
      <button className="primary" disabled={!online || !status || status === 'connecting'}
        onClick={() => void action('/api/agents/agy/connect')}>
        {status === 'connecting' ? '正在连接…' : '连接 Antigravity'}
      </button>
    </>}
  </div>;
}

async function copyCode(target: HTMLElement) {
  const button = target.closest('.md-code-copy');
  const code = button?.closest('.md-code-wrap')?.querySelector('pre code');
  if (!button || !code) return;
  try {
    await copyTextReliable(code.textContent || '');
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = '复制'; }, 1200);
  } catch { reportError('复制失败'); }
}

export function Timeline() {
  const list = useGateway(s => s.snapshot?.agy.messages);
  const session = useGateway(s => s.snapshot?.agy.sessionId);
  const sentCount = useComposer(s => s.sentCount);
  const [image, setImage] = useState<Preview | null>(null);
  const close = useCallback(() => setImage(null), []);
  useLayoutEffect(close, [session, close]);
  const [now, setNow] = useState(Date.now);
  const [showJump, setShowJump] = useState(false);
  const container = useRef<HTMLElement>(null);
  const sticky = useRef(true);
  const lastTop = useRef(0);
  const syncJump = useCallback((el: HTMLElement) => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJump(gap > 160);
  }, []);
  const follow = useCallback(() => {
    const el = container.current;
    if (!el) return;
    if (sticky.current) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
      setShowJump(false);
    } else {
      syncJump(el);
    }
  }, [syncJump]);
  const jumpToBottom = useCallback(() => {
    const el = container.current;
    if (!el) return;
    sticky.current = true;
    setShowJump(false);
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    lastTop.current = el.scrollHeight;
  }, []);
  useLayoutEffect(() => { sticky.current = true; setShowJump(false); }, [session, sentCount]);
  useLayoutEffect(follow, [list, session, sentCount, follow]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  return <div className="messages-wrap">
    <section id="messages" ref={container} className="messages" aria-label="对话消息"
      onLoadCapture={follow}
      onClick={e => {
        const target = e.target as HTMLElement;
        const button = target.closest<HTMLButtonElement>('.md-image-btn');
        const img = button?.querySelector<HTMLImageElement>('img.md-image');
        const url = img?.getAttribute('src') ?? '';
        if (img && isMediaUrl(url)) {
          e.preventDefault();
          setImage({ url, name: button?.title, alt: img.alt });
        } else {
          void copyCode(target);
        }
      }}
      onWheel={e => { if (e.deltaY < 0) sticky.current = false; }}
      onScroll={e => {
        const el = e.currentTarget;
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (el.scrollTop < lastTop.current - 2 && gap >= 24) sticky.current = false;
        else sticky.current = gap < 95;
        lastTop.current = el.scrollTop;
        setShowJump(gap > 160);
      }}>
      <div className="messages-inner">
        <Clock value={now}>
          {list?.length ? list.map(message => <MessageRow key={message.id} message={message} follow={follow} />) : <Welcome />}
        </Clock>
      </div>
    </section>
    {image && <ImageLightbox image={image} close={close} />}
    {showJump && <button type="button" className="scroll-bottom-btn" title="回到底部" aria-label="回到底部"
      onClick={jumpToBottom}><ArrowDown size={16} strokeWidth={2} aria-hidden="true" /></button>}
  </div>;
}
