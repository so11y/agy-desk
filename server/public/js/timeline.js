import { escapeHtml, renderMarkdown } from './markdown.js';

const COPY_ICON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const CHEVRON_RIGHT_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';
const CHEVRON_DOWN_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
const PLAN_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>';
const PLAN_DONE_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="8.5 12.2 10.8 14.5 15.5 9.8"/></svg>';
const PLAN_RUN_SVG = '<svg class="plan-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
const PLAN_TODO_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/></svg>';

const KIND_LABEL = {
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

const STATUS_LABEL = {
  pending: '准备中',
  in_progress: '执行中',
  completed: '已完成',
  failed: '失败',
};

function formatTime(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatDuration(start, end) {
  if (!start) return '';
  const ms = Math.max(0, (end || Date.now()) - start);
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function createBlockDom(block) {
  if (block.type === 'thought') {
    const det = document.createElement('details');
    det.className = 'thought-block';
    const sum = document.createElement('summary');
    const body = document.createElement('div');
    body.className = 'thought-body';
    det.appendChild(sum);
    det.appendChild(body);
    return { el: det, type: 'thought', sum, body, lastSig: '' };
  }

  if (block.type === 'tool') {
    const det = document.createElement('details');
    det.className = 'tool-card';
    const sum = document.createElement('summary');
    const detail = document.createElement('div');
    detail.className = 'tool-detail';
    det.appendChild(sum);
    det.appendChild(detail);
    return { el: det, type: 'tool', sum, detail, lastSig: '' };
  }

  if (block.type === 'plan') {
    const det = document.createElement('details');
    det.className = 'plan-card';
    det.open = true;
    const sum = document.createElement('summary');
    sum.className = 'plan-head';
    const progress = document.createElement('progress');
    progress.className = 'plan-progress';
    progress.value = 0;
    progress.max = 1;
    const list = document.createElement('div');
    list.className = 'plan-list';
    det.appendChild(sum);
    det.appendChild(progress);
    det.appendChild(list);
    return { el: det, type: 'plan', sum, progress, list, lastSig: '' };
  }

  const body = document.createElement('div');
  body.className = 'msg-body';
  return { el: body, type: 'text', lastSig: '' };
}

function formatToolStepText(block, isRunning) {
  const raw = String(block.title || block.name || '工具调用').trim();
  const hasLeadingVerb = /^(Ran|Running|Read|Reading|Edit|Edited|Editing|Search|Searched|Searching|View|Viewed|Check|Checked|List|Listed|Delete|Deleted|Move|Moved|Fetch|Fetched|已|正在)/i.test(raw);
  if (hasLeadingVerb) return raw;
  const runningPrefix = {
    execute: '正在执行 ',
    read: '正在读取 ',
    edit: '正在编辑 ',
    delete: '正在删除 ',
    move: '正在移动 ',
    search: '正在搜索 ',
    fetch: '正在访问 ',
  };
  const donePrefix = {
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

function updateBlockDom(bRef, block, isMsgStreaming) {
  const sig = JSON.stringify([block, block.type === 'thought' ? isMsgStreaming : false]);
  if (sig === bRef.lastSig) return false;
  bRef.lastSig = sig;

  if (block.type === 'thought') {
    const active = isMsgStreaming && !block.finishedAt;
    const dur = block.finishedAt ? formatDuration(block.startedAt, block.finishedAt) : '';
    bRef.sum.innerHTML = active
      ? `<span class="step-label shimmer-text">Thinking</span><span class="step-chevron">${CHEVRON_RIGHT_SVG}</span>`
      : `<span class="step-label">已思考${dur ? ' ' + dur : ''}</span><span class="step-chevron">${CHEVRON_RIGHT_SVG}</span>`;
    bRef.body.textContent = block.text || '';
    return true;
  }

  if (block.type === 'tool') {
    const st = block.status || 'pending';
    const isRunning = st === 'pending' || st === 'in_progress';
    const isFailed = st === 'failed';
    const kindLabel = KIND_LABEL[block.kind] || '工具';
    const statusLabel = STATUS_LABEL[st] || st;
    const dur = block.finishedAt ? formatDuration(block.startedAt, block.finishedAt) : '';
    const stepText = formatToolStepText(block, isRunning) + (isFailed ? '（失败）' : '');

    bRef.el.className = isFailed ? 'tool-card failed' : 'tool-card';
    bRef.sum.innerHTML = `<span class="step-label${isRunning ? ' shimmer-text' : ''}">${escapeHtml(stepText)}</span><span class="step-chevron">${CHEVRON_RIGHT_SVG}</span>`;

    const parts = [];
    parts.push(`<div class="tool-meta-line${isFailed ? ' failed' : ''}"><span>${escapeHtml(kindLabel)} · ${escapeHtml(statusLabel)}${dur ? ' · ' + dur : ''}</span></div>`);
    if (block.locations && block.locations.length) {
      const pills = block.locations.map((loc) => `<span class="tool-loc-pill">${escapeHtml(loc)}</span>`).join('');
      parts.push(`<div><div class="tool-sublabel">涉及文件</div><div class="tool-loc-list">${pills}</div></div>`);
    }
    if (block.inputPreview) {
      parts.push(`<div><div class="tool-sublabel">输入参数</div><pre class="tool-pre">${escapeHtml(block.inputPreview)}</pre></div>`);
    }
    if (block.outputPreview) {
      parts.push(`<div><div class="tool-sublabel">执行输出</div><pre class="tool-pre">${escapeHtml(block.outputPreview)}</pre></div>`);
    }
    if (!block.locations?.length && !block.inputPreview && !block.outputPreview) {
      parts.push(`<div class="muted">${isRunning ? '正在执行中...' : '无详细输出'}</div>`);
    }
    bRef.detail.innerHTML = parts.join('');
    return true;
  }

  if (block.type === 'plan') {
    const entries = block.entries || [];
    const total = entries.length;
    const doneCount = entries.filter((e) => e.status === 'completed').length;
    const activeEntry = entries.find((e) => e.status === 'in_progress');
    const allDone = total > 0 && doneCount === total;
    const titleText = activeEntry
      ? activeEntry.content
      : allDone
        ? '全部步骤已完成'
        : '执行计划';

    bRef.el.classList.toggle('all-done', allDone);
    bRef.progress.max = Math.max(1, total);
    bRef.progress.value = doneCount;
    bRef.sum.innerHTML = `
      <span class="plan-head-left">
        <span class="plan-head-icon">${PLAN_ICON_SVG}</span>
        <span class="plan-head-title">${escapeHtml(titleText)}</span>
      </span>
      <span class="plan-head-right">
        <span class="plan-count">${doneCount}/${total}</span>
        <span class="plan-chevron">${CHEVRON_DOWN_SVG}</span>
      </span>
    `;
    bRef.list.innerHTML = entries.map((e) => {
      const icon = e.status === 'completed' ? PLAN_DONE_SVG : e.status === 'in_progress' ? PLAN_RUN_SVG : PLAN_TODO_SVG;
      const cls = e.status === 'completed' ? 'done' : e.status === 'in_progress' ? 'active' : '';
      return `<div class="plan-item ${cls}"><span class="plan-mark">${icon}</span><span class="plan-text">${escapeHtml(e.content)}</span></div>`;
    }).join('');
    return true;
  }

  bRef.el.innerHTML = renderMarkdown(block.text);
  return true;
}

function createMessageDom(m, copyMessage) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.role}`;
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  const refs = {
    wrap,
    bubble,
    role: m.role,
    blockMap: new Map(),
    lastSig: '',
    latestText: '',
  };

  if (m.role === 'user') {
    refs.textNode = document.createElement('div');
    refs.attachments = document.createElement('div');
    refs.attachments.className = 'message-attachments';
    bubble.append(refs.attachments, refs.textNode);
  } else {
    const blocksWrap = document.createElement('div');
    blocksWrap.className = 'msg-blocks';
    const placeholder = document.createElement('div');
    placeholder.className = 'working-line';
    placeholder.style.display = 'none';
    placeholder.innerHTML = '<span class="shimmer-text">Working</span>';
    const errEl = document.createElement('div');
    errEl.className = 'inline-error';

    bubble.appendChild(blocksWrap);
    bubble.appendChild(placeholder);
    bubble.appendChild(errEl);

    refs.blocksWrap = blocksWrap;
    refs.placeholder = placeholder;
    refs.errEl = errEl;
  }

  wrap.appendChild(bubble);

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  refs.meta = meta;
  const copyBtn = document.createElement('button');
  copyBtn.className = 'mini-action';
  copyBtn.title = '复制';
  copyBtn.setAttribute('aria-label', '复制');
  copyBtn.innerHTML = COPY_ICON_SVG;
  copyBtn.onclick = () => copyMessage(copyBtn, refs.latestText);
  refs.copyBtn = copyBtn;
  const timeSpan = document.createElement('span');
  refs.timeSpan = timeSpan;
  refs.createdAt = m.createdAt;
  timeSpan.textContent = formatTime(m.createdAt);
  if (m.role === 'user') {
    meta.appendChild(timeSpan);
    meta.appendChild(copyBtn);
  } else {
    meta.appendChild(copyBtn);
    meta.appendChild(timeSpan);
  }
  wrap.appendChild(meta);
  return refs;
}

function updateMessageDom(refs, m) {
  if (m.role === 'user') {
    const sig = JSON.stringify(m.attachments || []);
    if (refs.lastSig === sig && refs.latestText === m.text) return false;
    refs.lastSig = sig;
    refs.attachments.replaceChildren();
    for (const attachment of m.attachments || []) {
      const chip = document.createElement('span');
      chip.textContent = attachment.name;
      chip.title = attachment.name;
      refs.attachments.appendChild(chip);
    }
    refs.copyBtn.hidden = !m.text;
    refs.latestText = m.text || '';
    refs.textNode.textContent = m.text || '';
    return true;
  }

  refs.latestText = m.text || '';
  const blocks = Array.isArray(m.blocks) && m.blocks.length > 0
    ? m.blocks
    : (m.text ? [{ id: 'legacy-' + m.id, type: 'text', text: m.text }] : []);

  let changed = false;
  const incoming = new Set(blocks.map((b) => b.id));
  for (const [bid, bRef] of refs.blockMap.entries()) {
    if (!incoming.has(bid)) {
      bRef.el.remove();
      refs.blockMap.delete(bid);
      changed = true;
    }
  }

  for (const [index, b] of blocks.entries()) {
    let bRef = refs.blockMap.get(b.id);
    if (!bRef || bRef.type !== b.type) {
      bRef?.el.remove();
      bRef = createBlockDom(b);
      refs.blockMap.set(b.id, bRef);
      refs.blocksWrap.appendChild(bRef.el);
      changed = true;
    }
    const at = refs.blocksWrap.children[index];
    if (at !== bRef.el) {
      refs.blocksWrap.insertBefore(bRef.el, at || null);
      changed = true;
    }
    if (updateBlockDom(bRef, b, Boolean(m.streaming))) {
      changed = true;
    }
  }

  const lastBlock = blocks[blocks.length - 1];
  const showWorking = Boolean(m.streaming && (!lastBlock || lastBlock.type !== 'text'));
  const stopped = !m.streaming && m.stopReason && m.stopReason !== 'end_turn' && !m.error;
  const terminal = JSON.stringify([m.streaming, showWorking, m.error, m.truncated, m.stopReason]);
  if (terminal !== refs.lastSig) changed = true;
  refs.lastSig = terminal;
  refs.placeholder.style.display = showWorking ? '' : 'none';
  if (refs.meta) refs.meta.style.display = m.streaming ? 'none' : '';
  if (m.error || m.truncated || stopped) {
    const reason = { cancelled: '已停止', refusal: '模型拒绝继续', max_tokens: '已达回复长度上限',
      max_turn_requests: '已达本轮请求上限' }[m.stopReason] || '回复已中止';
    refs.errEl.className = m.error || m.truncated ? 'inline-error' : 'muted msg-meta';
    refs.errEl.style.display = '';
    refs.errEl.textContent = m.error ? '错误: ' + m.error :
      [m.truncated && '内容过长，预览已截断', stopped && reason].filter(Boolean).join(' · ');
  } else {
    refs.errEl.style.display = 'none';
  }
  return changed;
}

export function createTimeline(messages, { onConnect, copyText, showError }) {
  const msgDomMap = new Map();

  async function copyMessage(button, text) {
    try {
      await copyText(text);
      button.innerHTML = CHECK_ICON_SVG;
      button.classList.add('copied');
      setTimeout(() => {
        button.innerHTML = COPY_ICON_SVG;
        button.classList.remove('copied');
      }, 1200);
    } catch { showError('复制失败'); }
  }

  messages.addEventListener('click', async (event) => {
    const button = event.target.closest('.md-code-copy');
    const code = button?.closest('.md-code-wrap')?.querySelector('pre code');
    if (!code) return;
    try {
      await copyText(code.textContent);
      button.textContent = '已复制';
      setTimeout(() => { button.textContent = '复制'; }, 1200);
    } catch { showError('复制失败'); }
  });

  function clear() {
    msgDomMap.clear();
    messages.replaceChildren();
    delete messages.dataset.emptyKey;
  }

  function refreshTimes() {
    for (const refs of msgDomMap.values()) refs.timeSpan.textContent = formatTime(refs.createdAt);
  }

  function renderMessages(agy, isOnline) {
    const list = agy.messages || [];
    const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 95;

    if (list.length === 0) {
      msgDomMap.clear();
      const wantKey = isOnline ? 'empty-online' : `empty-offline-${agy.status}`;
      if (messages.dataset.emptyKey !== wantKey) {
        messages.dataset.emptyKey = wantKey;
        messages.innerHTML = '';
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.innerHTML = isOnline
          ? `<h2>你好，Antigravity 已就绪</h2><p>点击下方模型可随时切换 Gemini / Claude 与思考强度。</p>`
          : `<h2>连接本机 Antigravity</h2><p>点击下方按钮建立 ACP 会话。</p>`;
        if (!isOnline) {
          const b = document.createElement('button');
          b.className = 'primary';
          b.textContent = agy.status === 'connecting' ? '正在连接...' : '连接 Antigravity (agy)';
          b.disabled = agy.status === 'connecting';
          b.onclick = onConnect;
          empty.appendChild(b);
        }
        messages.appendChild(empty);
      }
      return;
    }

    if (messages.dataset.emptyKey) {
      delete messages.dataset.emptyKey;
      messages.innerHTML = '';
    }

    const incomingIds = new Set(list.map((m) => m.id));
    for (const [id, refs] of msgDomMap.entries()) {
      if (!incomingIds.has(id)) {
        refs.wrap.remove();
        msgDomMap.delete(id);
      }
    }

    let changed = false;
    for (const [index, m] of list.entries()) {
      let refs = msgDomMap.get(m.id);
      if (!refs) {
        refs = createMessageDom(m, copyMessage);
        msgDomMap.set(m.id, refs);
        messages.appendChild(refs.wrap);
        changed = true;
      }
      const at = messages.children[index];
      if (at !== refs.wrap) {
        messages.insertBefore(refs.wrap, at || null);
        changed = true;
      }
      if (updateMessageDom(refs, m)) {
        changed = true;
      }
    }

    if (changed && atBottom) {
      messages.scrollTop = messages.scrollHeight;
    }
  }

  return { renderMessages, clear, refreshTimes };
}
