import { CheckCircle2, ChevronDown, ChevronRight, Circle, ListChecks, LoaderCircle } from 'lucide-react';
import { Thumbnail } from './ImageLightbox';
import { formatDuration } from '../lib/time';
import type { PlanBlock, ThoughtBlock, ToolBlock } from '../types/gateway';

const KIND_LABEL: Record<string, string> = {
  read: '读取',
  edit: '编辑',
  delete: '删除',
  move: '移动',
  search: '搜索',
  execute: '命令',
  think: '思考',
  fetch: '网络',
  switch_mode: '模式',
  other: '工具',
};

const STATUS_LABEL: Record<string, string> = {
  pending: '准备中',
  in_progress: '执行中',
  completed: '已完成',
  failed: '失败',
};

function formatToolStepText(block: ToolBlock, isRunning: boolean) {
  const raw = String(block.title || block.name || '工具调用').trim();
  const hasLeadingVerb = /^(Ran|Running|Read|Reading|Edit|Edited|Editing|Search|Searched|Searching|View|Viewed|Check|Checked|List|Listed|Delete|Deleted|Move|Moved|Fetch|Fetched|已|正在)/i.test(raw);
  if (hasLeadingVerb) return raw;
  const runningPrefix: Record<string, string> = {
    execute: '正在执行 ',
    read: '正在读取 ',
    edit: '正在编辑 ',
    delete: '正在删除 ',
    move: '正在移动 ',
    search: '正在搜索 ',
    fetch: '正在访问 ',
  };
  const donePrefix: Record<string, string> = {
    execute: '已执行 ',
    read: '已读取 ',
    edit: '已编辑 ',
    delete: '已删除 ',
    move: '已移动 ',
    search: '已搜索 ',
    fetch: '已访问 ',
  };
  const prefix = (isRunning ? runningPrefix[block.kind] : donePrefix[block.kind]) || '';
  return prefix + raw;
}

function Plan({ block }: { block: PlanBlock }) {
  const entries = block.entries;
  const done = entries.filter(e => e.status === 'completed').length;
  const complete = done > 0 && done === entries.length;
  const title = entries.find(e => e.status === 'in_progress')?.content ||
    (complete ? '全部步骤已完成' : '执行计划');
  return <details className={'plan-card' + (complete ? ' all-done' : '')} open>
    <summary className="plan-head">
      <span className="plan-head-left">
        <ListChecks className="plan-head-icon" size={16} />
        <span className="plan-head-title">{title}</span>
      </span>
      <span className="plan-head-right">
        <span className="plan-count">{done}/{entries.length}</span>
        <ChevronDown className="plan-chevron" size={15} />
      </span>
    </summary>
    <progress className="plan-progress" aria-label="计划进度" value={done} max={Math.max(1, entries.length)} />
    <div className="plan-list">
      {entries.map((entry, i) => {
        const finished = entry.status === 'completed';
        const running = entry.status === 'in_progress';
        return <div key={i} className={'plan-item ' + (finished ? 'done' : running ? 'active' : '')}>
          <span className="plan-mark">{finished ? <CheckCircle2 size={15} /> :
            running ? <LoaderCircle className="plan-spin" size={15} /> : <Circle size={14} />}</span>
          <span className="plan-text">{entry.content}</span>
        </div>;
      })}
    </div>
  </details>;
}

export function StepBlock({ block, streaming }: { block: ThoughtBlock | ToolBlock | PlanBlock; streaming: boolean }) {
  if (block.type === 'plan') return <Plan block={block} />;
  const duration = block.finishedAt ? formatDuration(block.startedAt, block.finishedAt) : '';
  const chevron = <ChevronRight className="step-chevron" size={14} />;
  if (block.type === 'thought') {
    const thinking = streaming && !block.finishedAt;
    return <details className="thought-block">
      <summary><span className={'step-label' + (thinking ? ' shimmer-text' : '')}>
        {thinking ? 'Thinking' : ('已思考 ' + duration).trim()}
      </span>{chevron}</summary>
      <div className="thought-body">{block.text}</div>
    </details>;
  }
  const status = block.status || 'pending';
  const unfinished = status === 'pending' || status === 'in_progress';
  const interrupted = unfinished && !streaming;
  const running = unfinished && streaming;
  const failed = status === 'failed' ? ' failed' : '';
  return <details className={'tool-card' + failed}>
    <summary><span className={'step-label' + (running ? ' shimmer-text' : '')}>
      {interrupted ? '已中断 · ' + (block.name || block.title || '工具调用') : formatToolStepText(block, running)}{failed && '（失败）'}
    </span>{chevron}</summary>
    <div className="tool-detail">
      <div className={'tool-meta-line' + failed}>
        {[KIND_LABEL[block.kind] || '工具', interrupted ? '已中断' : STATUS_LABEL[status] || status, duration].filter(Boolean).join(' · ')}
      </div>
      {!!block.locations?.length && <div><div className="tool-sublabel">涉及文件</div>
        <div className="tool-loc-list">{block.locations.map((loc, i) => <span className="tool-loc-pill" key={i}>{loc}</span>)}</div>
      </div>}
      {block.inputPreview && <div><div className="tool-sublabel">输入参数</div><pre className="tool-pre">{block.inputPreview}</pre></div>}
      {block.outputPreview && <div><div className="tool-sublabel">执行输出</div><pre className="tool-pre">{block.outputPreview}</pre></div>}
      {!!block.images?.length && <div className="tool-images">
        {block.images.map((image, i) => <Thumbnail key={image.id + '-' + i} {...image} />)}
      </div>}
      {!block.images?.length && !block.locations?.length && !block.inputPreview && !block.outputPreview &&
        <div className="muted">{running ? '正在执行中…' : '无详细输出'}</div>}
    </div>
  </details>;
}
