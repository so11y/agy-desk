import { escapeHtml } from './markdown.js';
import { createTimeline } from './timeline.js';

const els = {
  appShell: document.getElementById('appShell'),
  chatTitle: document.getElementById('chatTitle'),
  tierBtn: document.getElementById('tierBtn'),
  accountPopover: document.getElementById('accountPopover'),
  accountName: document.getElementById('accountName'),
  accountEmail: document.getElementById('accountEmail'),
  accountTags: document.getElementById('accountTags'),
  cwdInput: document.getElementById('cwdInput'),
  applyCwdBtn: document.getElementById('applyCwdBtn'),
  projectTree: document.getElementById('projectTree'),
  errorBanner: document.getElementById('errorBanner'),
  messages: document.getElementById('messages'),
  permTray: document.getElementById('permTray'),
  queueTray: document.getElementById('queueTray'),
  promptInput: document.getElementById('promptInput'),
  attachBtn: document.getElementById('attachBtn'),
  attachMenu: document.getElementById('attachMenu'),
  attachmentTray: document.getElementById('attachmentTray'),
  dropOverlay: document.getElementById('dropOverlay'),
  stopBtn: document.getElementById('stopBtn'),
  sendBtn: document.getElementById('sendBtn'),
  modelTrigger: document.getElementById('modelTrigger'),
  modelLabel: document.getElementById('modelLabel'),
  thoughtLabel: document.getElementById('thoughtLabel'),
  approvalTrigger: document.getElementById('approvalTrigger'),
  approvalIcon: document.getElementById('approvalIcon'),
  approvalLabel: document.getElementById('approvalLabel'),
  approvalPopover: document.getElementById('approvalPopover'),
  sheetBackdrop: document.getElementById('sheetBackdrop'),
  closeSheetBtn: document.getElementById('closeSheetBtn'),
  configSheetBody: document.getElementById('configSheetBody'),
  settingsTrigger: document.getElementById('settingsTrigger'),
  sidebarAcpDot: document.getElementById('sidebarAcpDot'),
  sidebarAcpText: document.getElementById('sidebarAcpText'),
  settingsBackdrop: document.getElementById('settingsBackdrop'),
  closeSettingsBtn: document.getElementById('closeSettingsBtn'),
  settingsAcpDesc: document.getElementById('settingsAcpDesc'),
  settingsAcpBtn: document.getElementById('settingsAcpBtn'),
  defaultTurboToggle: document.getElementById('defaultTurboToggle'),
  sidebar: document.getElementById('sidebar'),
  backdrop: document.getElementById('backdrop'),
  menuBtn: document.getElementById('menuBtn'),
  authOverlay: document.getElementById('authOverlay'),
  tokenInput: document.getElementById('tokenInput'),
  pairBtn: document.getElementById('pairBtn'),
  authErr: document.getElementById('authErr'),
};

const SHIELD_ASK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>';
const SHIELD_TURBO_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
const SEND_ARROW_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>';
const SESSION_SPINNER_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
const ARCHIVE_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="5" rx="1"/><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"/><path d="M10 13h4"/></svg>';
const RESTORE_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>';

let snapshot = null;
let ws = null;
let reconnectTimer = null;
let gatewayOnline = true;
let checkingOnline = false;
let submitting = false;
let acpBusyAction = false;
let savingSettings = false;
let authGen = 0;
const pendingRequests = new Set();
const drafts = [];

const timeline = createTimeline(els.messages, { onConnect: doConnect, copyText: copyTextReliable, showError });
let lastSidebarKey = '';
let lastPermKey = '';
let lastConfigKey = '';
let lastQueueKey = '';

// VisualViewport lock for mobile soft keyboard
let baselineHeight = window.innerHeight;
let viewportWidth = window.innerWidth;
function syncViewport() {
  const vv = window.visualViewport;
  const h = vv ? Math.round(vv.height) : window.innerHeight;
  const top = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  const atBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 95;
  const editable = document.activeElement?.matches('textarea, input, [contenteditable="true"]');
  if (viewportWidth !== window.innerWidth) {
    viewportWidth = window.innerWidth;
    baselineHeight = Math.max(window.innerHeight, h);
  } else if (!editable && top === 0) {
    baselineHeight = h;
  } else {
    baselineHeight = Math.max(baselineHeight, h);
  }
  document.documentElement.style.setProperty('--visible-height', h + 'px');
  document.documentElement.style.setProperty('--visible-top', top + 'px');
  const kbOpen = Boolean(editable && baselineHeight - h > 120);
  const wasOpen = document.body.classList.contains('kb-open');
  document.body.classList.toggle('kb-open', kbOpen);
  if (kbOpen && !wasOpen && atBottom) {
    requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  }
  if (!kbOpen && top === 0 && window.scrollY !== 0) window.scrollTo(0, 0);
}

window.addEventListener('orientationchange', () => {
  viewportWidth = 0;
  requestAnimationFrame(syncViewport);
});
document.addEventListener('focusin', syncViewport);
document.addEventListener('focusout', () => setTimeout(syncViewport, 80));
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncViewport);
  window.visualViewport.addEventListener('scroll', syncViewport);
}
window.addEventListener('resize', syncViewport);
els.promptInput.addEventListener('blur', () => {
  setTimeout(() => {
    window.scrollTo(0, 0);
    syncViewport();
  }, 60);
});
syncViewport();

let sidebarCollapsed = false;
try { sidebarCollapsed = localStorage.getItem('agyDesk.sidebarCollapsed') === '1'; } catch {}
function syncSidebar() {
  const desktop = window.innerWidth > 768;
  const expanded = desktop ? !sidebarCollapsed : els.sidebar.classList.contains('open');
  els.appShell.classList.toggle('sidebar-collapsed', desktop && sidebarCollapsed);
  els.menuBtn.setAttribute('aria-expanded', String(expanded));
  els.menuBtn.title = expanded ? '收起侧栏' : '展开侧栏';
  els.sidebar.inert = !expanded;
}
function closeDrawer() {
  els.sidebar.classList.remove('open');
  els.backdrop.classList.remove('show');
  syncSidebar();
}
window.addEventListener('resize', () => window.innerWidth > 768 ? closeDrawer() : syncSidebar());
syncSidebar();
els.menuBtn.onclick = () => {
  els.promptInput.blur();
  if (window.innerWidth > 768) {
    sidebarCollapsed = !sidebarCollapsed;
    try { localStorage.setItem('agyDesk.sidebarCollapsed', sidebarCollapsed ? '1' : '0'); } catch {}
  } else {
    els.sidebar.classList.toggle('open');
    els.backdrop.classList.toggle('show');
  }
  syncSidebar();
};
els.backdrop.onclick = closeDrawer;

function openSheet() {
  els.promptInput.blur?.();
  closeSettings();
  els.sheetBackdrop.classList.add('show');
}
function closeSheet() {
  els.sheetBackdrop.classList.remove('show');
}
function openSettings() {
  els.promptInput.blur?.();
  closeDrawer();
  closeSheet();
  els.accountPopover.classList.remove('show');
  els.approvalPopover.classList.remove('show');
  els.settingsBackdrop.classList.add('show');
}
function closeSettings() {
  els.settingsBackdrop.classList.remove('show');
}
els.modelTrigger.onclick = () => openSheet();
els.closeSheetBtn.onclick = closeSheet;
els.sheetBackdrop.onclick = (e) => {
  if (e.target === els.sheetBackdrop) closeSheet();
};
els.settingsTrigger.onclick = () => openSettings();
els.closeSettingsBtn.onclick = closeSettings;
els.settingsBackdrop.onclick = (e) => {
  if (e.target === els.settingsBackdrop) closeSettings();
};
els.settingsAcpBtn.onclick = async () => {
  if (acpBusyAction || !gatewayOnline || !snapshot) return;
  const st = snapshot.agy.status;
  if (st === 'connecting') return;
  acpBusyAction = true;
  renderSettings(snapshot.agy);
  try {
    if (st === 'connected' || st === 'busy') await doDisconnect();
    else await doConnect();
  } finally {
    acpBusyAction = false;
    if (snapshot) renderSettings(snapshot.agy);
  }
};
els.defaultTurboToggle.onchange = async () => {
  if (savingSettings || !gatewayOnline || !snapshot) {
    if (snapshot) els.defaultTurboToggle.checked = snapshot.agy.defaultApprovalPolicy === 'turbo';
    return;
  }
  const desired = els.defaultTurboToggle.checked ? 'turbo' : 'ask';
  savingSettings = true;
  renderSettings(snapshot.agy);
  try {
    await api('/api/settings', { defaultApprovalPolicy: desired });
  } catch (err) {
    showError(err.message);
  } finally {
    savingSettings = false;
    if (snapshot) renderSettings(snapshot.agy);
  }
};

els.tierBtn.onclick = (e) => {
  e.stopPropagation();
  setAttachMenu(false);
  els.approvalPopover.classList.remove('show');
  els.accountPopover.classList.toggle('show');
};
els.approvalTrigger.onclick = (e) => {
  e.stopPropagation();
  setAttachMenu(false);
  els.accountPopover.classList.remove('show');
  els.approvalPopover.classList.toggle('show');
};
for (const optBtn of els.approvalPopover.querySelectorAll('.approval-option')) {
  optBtn.onclick = async (e) => {
    e.stopPropagation();
    const policy = optBtn.dataset.policy;
    els.approvalPopover.classList.remove('show');
    if (!policy || !gatewayOnline) return;
    try {
      await api('/api/session/approval-policy', { policy });
    } catch (err) {
      showError(err.message);
    }
  };
}
document.addEventListener('click', (e) => {
  if (!els.attachBtn.contains(e.target) && !els.attachMenu.contains(e.target)) setAttachMenu(false);
  if (!els.accountPopover.contains(e.target) && e.target !== els.tierBtn) {
    els.accountPopover.classList.remove('show');
  }
  if (!els.approvalPopover.contains(e.target) && !els.approvalTrigger.contains(e.target)) {
    els.approvalPopover.classList.remove('show');
  }
});

async function copyTextReliable(text) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* Fall back when clipboard permission is unavailable. */ }
  }
  const previous = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.className = 'clipboard-source';
  ta.readOnly = true;
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    if (!document.execCommand('copy')) throw new Error('复制失败');
  } finally {
    ta.remove();
    previous?.focus({ preventScroll: true });
  }
}

async function api(path, body) {
  const generation = authGen;
  const controller = new AbortController();
  pendingRequests.add(controller);
  const timer = setTimeout(() => controller.abort(), path === '/api/state' ? 8000 : 65000);
  try {
    const res = await fetch(path, {
      signal: controller.signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (generation !== authGen) return;
    if (res.status === 401 && path !== '/api/auth/pair') {
      requirePairing();
      return;
    }
    const data = await res.json();
    if (generation !== authGen) return;
    if (!res.ok || data.ok === false) {
      throw Object.assign(new Error(data.error || `请求失败 (${res.status})`), {
        code: data.code, expiredIds: data.expiredIds,
      });
    }
    if (path !== '/api/state' && data.snapshot && !authRequired && snapshot?.instanceId === data.snapshot.instanceId) {
      acceptSnapshot(data.snapshot);
    }
    return data;
  } catch (err) {
    if (generation === authGen) throw err;
  } finally {
    pendingRequests.delete(controller);
    clearTimeout(timer);
  }
}

function shortTierLabel(tierName) {
  if (!tierName) return 'Pro';
  if (/ultra/i.test(tierName)) return 'Ultra';
  if (/pro/i.test(tierName)) return 'Pro';
  if (/enterprise/i.test(tierName)) return 'Enterprise';
  if (/team/i.test(tierName)) return 'Team';
  if (/free/i.test(tierName)) return 'Free';
  return tierName;
}

function showError(msg) {
  if (!msg) {
    els.errorBanner.classList.remove('show');
    els.errorBanner.textContent = '';
    return;
  }
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.add('show');
}

function getConfigValueLabel(configOptions, id) {
  const cfg = (configOptions || []).find((c) => c.id === id);
  if (!cfg) return '';
  const opt = (cfg.options || []).find((o) => o.value === cfg.currentValue);
  return opt?.name || cfg.currentValue || '';
}

function updateSendButton() {
  const agy = snapshot?.agy;
  const isOnline = gatewayOnline && agy && (agy.status === 'connected' || agy.status === 'busy');
  const busy = agy?.status === 'busy';
  els.stopBtn.hidden = !busy;
  els.stopBtn.disabled = !gatewayOnline || !busy;
  if (els.sendBtn.dataset.icon !== 'send') {
    els.sendBtn.innerHTML = SEND_ARROW_SVG;
    els.sendBtn.dataset.icon = 'send';
  }
  const label = busy ? '加入排队' : '发送';
  els.sendBtn.title = label;
  els.sendBtn.setAttribute('aria-label', label);
  els.sendBtn.className = 'send-circle';
  els.attachBtn.disabled = submitting || !isOnline || drafts.length >= 5;
  els.sendBtn.disabled = submitting || !isOnline || drafts.some(d => !d.id) ||
    (!els.promptInput.value.trim() && !drafts.length);
}

function setAttachMenu(open) {
  els.attachMenu.hidden = !open;
  els.attachBtn.setAttribute('aria-expanded', String(open));
}

els.attachBtn.onclick = () => {
  if (window.innerWidth <= 768 || window.matchMedia?.('(pointer: coarse)').matches) {
    els.promptInput.blur();
    setAttachMenu(els.attachMenu.hidden);
  } else document.getElementById('filePicker').click();
};
for (const [button, input] of [['takePhoto', 'cameraPicker'], ['pickPhotos', 'photoPicker'], ['pickFiles', 'filePicker']]) {
  const picker = document.getElementById(input);
  document.getElementById(button).onclick = () => {
    setAttachMenu(false);
    picker.click();
  };
  picker.onchange = () => {
    addFiles([...picker.files]);
    picker.value = '';
  };
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') setAttachMenu(false);
});
els.promptInput.addEventListener('paste', e => {
  const files = e.clipboardData?.files;
  if (!files?.length) return;
  if (els.attachBtn.disabled || submitting || !gatewayOnline || !snapshot?.agy.sessionId || authRequired) return;
  const hasText = Boolean(e.clipboardData.getData?.('text/plain'));
  if (!hasText) e.preventDefault();
  addFiles([...files]);
});
let dragDepth = 0;
function hideDrop() {
  dragDepth = 0;
  els.dropOverlay.hidden = true;
}
document.addEventListener('dragenter', e => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  if (!els.attachBtn.disabled) els.dropOverlay.hidden = false;
});
document.addEventListener('dragover', e => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
document.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) hideDrop();
});
document.addEventListener('drop', e => {
  hideDrop();
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});
window.addEventListener('blur', hideDrop);

function forgetDraft(draft) {
  const index = drafts.indexOf(draft);
  if (index < 0) return;
  drafts.splice(index, 1);
  draft.xhr?.abort();
  if (draft.preview) URL.revokeObjectURL(draft.preview);
  draft.chip.remove();
  els.attachmentTray.hidden = !drafts.length;
}

function resetAttachments() {
  hideDrop();
  setAttachMenu(false);
  for (const draft of [...drafts]) forgetDraft(draft);
}

function addFiles(files) {
  if (submitting || !gatewayOnline || !snapshot?.agy.sessionId || authRequired) return;
  let total = drafts.reduce((sum, d) => sum + d.file.size, 0);
  for (const file of files) {
    if (drafts.length >= 5) { showError('每条消息最多 5 个附件'); break; }
    if (file.size > 10 * 1024 * 1024) { showError('单个附件不能超过 10 MiB'); continue; }
    if (total + file.size > 20 * 1024 * 1024) { showError('附件总大小不能超过 20 MiB'); continue; }
    total += file.size;
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';
    const info = document.createElement('div');
    const name = document.createElement('div');
    name.textContent = name.title = file.name;
    const status = document.createElement('div');
    status.className = 'attachment-status';
    const retry = document.createElement('button');
    retry.textContent = '重试';
    retry.hidden = true;
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.setAttribute('aria-label', '移除 ' + file.name);
    const size = file.size < 1024 ? file.size + ' B' : file.size < 1048576 ?
      Math.ceil(file.size / 1024) + ' KiB' : (file.size / 1048576).toFixed(1) + ' MiB';
    const draft = { file, chip, status, size, retry, remove, sessionId: snapshot.agy.sessionId };
    if (/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = draft.preview = URL.createObjectURL(file);
      chip.appendChild(img);
    } else {
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      chip.appendChild(icon);
    }
    status.textContent = size + ' · 等待上传';
    info.append(name, status);
    chip.append(info, retry, remove);
    retry.onclick = () => {
      retry.hidden = true;
      status.textContent = size + ' · 等待上传';
      pumpUploads();
    };
    remove.onclick = () => {
      forgetDraft(draft);
      if (draft.id) api('/api/attachments/remove', { id: draft.id }).catch(e => showError(e.message));
      pumpUploads();
    };
    drafts.push(draft);
    els.attachmentTray.hidden = false;
    els.attachmentTray.appendChild(chip);
  }
  pumpUploads();
}

function pumpUploads() {
  updateSendButton();
  let slots = 2 - drafts.filter(d => d.xhr).length;
  for (const draft of drafts) {
    if (!slots) break;
    if (draft.id || draft.xhr || !draft.retry.hidden) continue;
    slots--;
    const xhr = draft.xhr = new XMLHttpRequest();
    const { file, status, size } = draft;
    xhr.open('POST', '/api/attachments/upload');
    xhr.responseType = 'json';
    xhr.timeout = 120_000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Upload-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Session-Id', draft.sessionId);
    status.textContent = size + ' · 0%';
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && e.total) status.textContent = size + ' · ' + Math.floor(e.loaded * 100 / e.total) + '%';
    };
    xhr.onloadend = () => {
      if (!drafts.includes(draft) || draft.xhr !== xhr) return;
      draft.xhr = null;
      if (xhr.status === 401) return requirePairing();
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.attachment?.id) {
        draft.id = xhr.response.attachment.id;
        status.textContent = size + ' · 已上传';
      } else {
        draft.retry.hidden = false;
        status.textContent = status.title = xhr.response?.error || '上传失败';
      }
      pumpUploads();
    };
    xhr.send(file);
  }
}

function renderQueue(queued) {
  const list = Array.isArray(queued) ? queued : [];
  const key = JSON.stringify(list);
  if (key === lastQueueKey) return;
  lastQueueKey = key;

  els.queueTray.replaceChildren();
  els.queueTray.hidden = list.length === 0;
  if (!list.length) return;

  const head = document.createElement('div');
  head.className = 'queue-head';
  head.textContent = `排队中 · ${list.length}`;
  els.queueTray.appendChild(head);

  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'queue-row';
    const text = document.createElement('span');
    text.className = 'queue-text';
    text.textContent = [item.attachments?.length ? `[${item.attachments.length} 个附件]` : '', item.text].filter(Boolean).join(' ');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'queue-remove';
    btn.title = '取消排队';
    btn.setAttribute('aria-label', '取消排队');
    btn.textContent = '×';
    btn.onclick = () => api('/api/chat/queue/remove', { id: item.id }).catch((e) => showError(e.message));
    row.appendChild(text);
    row.appendChild(btn);
    els.queueTray.appendChild(row);
  }
}

function renderConfigSheet(configOptions) {
  const visibleOptions = (configOptions || []).filter((cfg) => cfg.id !== 'mode');
  const key = JSON.stringify(visibleOptions);
  if (key === lastConfigKey) return;
  lastConfigKey = key;

  els.configSheetBody.innerHTML = '';
  if (visibleOptions.length === 0) {
    els.configSheetBody.innerHTML = '<div class="config-hint muted">连接 Antigravity 后可切换模型与思考强度</div>';
    return;
  }
  const titleMap = {
    model: '选择模型',
    thought_level: '思考强度',
  };
  for (const cfg of visibleOptions) {
    const group = document.createElement('div');
    const heading = document.createElement('div');
    heading.className = 'cfg-group-title';
    heading.textContent = titleMap[cfg.id] || cfg.name || cfg.id;
    group.appendChild(heading);

    const chips = document.createElement('div');
    chips.className = 'cfg-chips';
    for (const opt of cfg.options || []) {
      const btn = document.createElement('button');
      btn.className = `cfg-chip ${opt.value === cfg.currentValue ? 'selected' : ''}`;
      btn.textContent = opt.name || opt.value;
      btn.onclick = async () => {
        try {
          await api('/api/session/config', { configId: cfg.id, value: opt.value });
        } catch (e) {
          showError(e.message);
        }
      };
      chips.appendChild(btn);
    }
    group.appendChild(chips);
    els.configSheetBody.appendChild(group);
  }
}

function formatShortAge(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function buildSessionRow(s, agy, isOnline, { archived = false } = {}) {
  const isCurrent = s.sessionId === agy.sessionId;
  const isRunning = isCurrent && agy.status === 'busy';

  const row = document.createElement('div');
  row.className = `session-row ${isCurrent ? 'active' : ''}`;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'session-item';
  btn.disabled = !gatewayOnline || !isOnline || (agy.status === 'busy' && !isCurrent);

  const main = document.createElement('span');
  main.className = 'session-main';
  if (isRunning) {
    const spin = document.createElement('span');
    spin.className = 'session-spinner';
    spin.title = '执行中';
    spin.innerHTML = SESSION_SPINNER_SVG;
    main.appendChild(spin);
  }
  const titleEl = document.createElement('span');
  titleEl.className = 'session-title';
  titleEl.textContent = s.title || s.sessionId;
  main.appendChild(titleEl);
  btn.appendChild(main);

  const age = formatShortAge(s.updatedAt);
  if (age) {
    const timeEl = document.createElement('span');
    timeEl.className = 'session-time';
    timeEl.textContent = age;
    btn.appendChild(timeEl);
  }

  btn.onclick = async () => {
    if (isCurrent) {
      closeDrawer();
      return;
    }
    try {
      await api('/api/session/load', { sessionId: s.sessionId, cwd: s.cwd, title: s.title });
      closeDrawer();
    } catch (e) {
      showError(e.message);
    }
  };
  row.appendChild(btn);

  if (!isRunning) {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'session-action-btn';
    actionBtn.title = archived ? '取消归档' : '归档会话';
    actionBtn.setAttribute('aria-label', archived ? '取消归档' : '归档会话');
    actionBtn.innerHTML = archived ? RESTORE_ICON_SVG : ARCHIVE_ICON_SVG;
    actionBtn.disabled = !gatewayOnline;
    actionBtn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api('/api/session/archive', { sessionId: s.sessionId, archived: !archived });
      } catch (err) {
        showError(err.message);
      }
    };
    row.appendChild(actionBtn);
  }

  return row;
}

function renderSidebar(agy, isOnline) {
  const sidebarKey = JSON.stringify({
    gatewayOnline,
    status: agy.status,
    sessionId: agy.sessionId,
    cwd: agy.cwd,
    projects: agy.projects,
    archivedSessions: agy.archivedSessions || [],
    minuteBucket: Math.floor(Date.now() / 60_000),
  });
  if (sidebarKey === lastSidebarKey) return;
  lastSidebarKey = sidebarKey;

  const prevArchivedOpen = Boolean(els.projectTree.querySelector?.('.archived-section')?.open);
  els.projectTree.innerHTML = '';
  const projects = agy.projects || [];
  const archived = agy.archivedSessions || [];
  if (projects.length === 0 && archived.length === 0) {
    els.projectTree.innerHTML = '<div class="project-hint muted">暂无项目目录</div>';
    return;
  }

  for (const proj of projects) {
    const group = document.createElement('div');
    group.className = 'project-group';

    const header = document.createElement('div');
    header.className = `project-header ${proj.active ? 'active' : ''}`;
    header.title = proj.cwd;

    const nameEl = document.createElement('div');
    nameEl.className = 'project-name';
    nameEl.textContent = `📁 ${proj.name}`;

    const addChatBtn = document.createElement('button');
    addChatBtn.className = 'project-add-btn';
    addChatBtn.textContent = '＋';
    addChatBtn.title = `在 ${proj.name} 新建对话`;
    addChatBtn.disabled = !gatewayOnline || !isOnline || agy.status === 'busy';
    addChatBtn.onclick = async () => {
      try {
        await api('/api/session/new', { cwd: proj.cwd });
        closeDrawer();
      } catch (e) {
        showError(e.message);
      }
    };

    header.appendChild(nameEl);
    header.appendChild(addChatBtn);
    group.appendChild(header);

    if (!proj.sessions || proj.sessions.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'session-hint muted';
      hint.textContent = '暂无历史对话';
      group.appendChild(hint);
    } else {
      for (const s of proj.sessions) {
        group.appendChild(buildSessionRow(s, agy, isOnline, { archived: false }));
      }
    }
    els.projectTree.appendChild(group);
  }

  if (archived.length > 0) {
    const details = document.createElement('details');
    details.className = 'archived-section';
    if (prevArchivedOpen) details.open = true;
    const summary = document.createElement('summary');
    summary.className = 'archived-summary';
    summary.textContent = `已归档 (${archived.length})`;
    details.appendChild(summary);
    const list = document.createElement('div');
    list.className = 'archived-list';
    for (const s of archived) {
      list.appendChild(buildSessionRow(s, agy, isOnline, { archived: true }));
    }
    details.appendChild(list);
    els.projectTree.appendChild(details);
  }
}

function renderPermissions(perms) {
  const key = JSON.stringify(perms || []);
  if (key === lastPermKey) return;
  lastPermKey = key;

  els.permTray.innerHTML = '';
  for (const p of perms || []) {
    const card = document.createElement('div');
    card.className = 'perm-card';
    const rawHtml = p.rawInput ? `<div class="perm-raw">${escapeHtml(typeof p.rawInput === 'string' ? p.rawInput : JSON.stringify(p.rawInput, null, 2))}</div>` : '';
    card.innerHTML = `<div class="perm-title">需要确认：${escapeHtml(p.title)}</div>${rawHtml}`;
    const actions = document.createElement('div');
    actions.className = 'perm-actions';
    for (const opt of p.options) {
      const btn = document.createElement('button');
      btn.textContent = opt.name || opt.optionId;
      if (/allow/i.test(opt.kind || '')) btn.className = 'primary';
      if (/reject/i.test(opt.kind || '')) btn.className = 'danger';
      btn.onclick = () => api(`/api/permissions/${encodeURIComponent(p.id)}`, { optionId: opt.optionId }).catch((e) => showError(e.message));
      actions.appendChild(btn);
    }
    card.appendChild(actions);
    els.permTray.appendChild(card);
  }
}

function render() {
  if (!snapshot) return;
  const agy = snapshot.agy;
  const isOnline = agy.status === 'connected' || agy.status === 'busy';
  const busy = agy.status === 'busy';

  els.chatTitle.textContent = isOnline ? (agy.sessionTitle || '新对话') : 'Agy Desk';

  // Clean top-right Pro pill only
  if (!gatewayOnline) {
    els.tierBtn.textContent = '离线';
    els.tierBtn.className = 'pro-pill offline';
  } else {
    els.tierBtn.textContent = shortTierLabel(agy.tier?.name);
    els.tierBtn.className = 'pro-pill';
  }

  els.accountName.textContent = agy.account?.name || 'Antigravity';
  els.accountEmail.textContent = agy.account?.email || '未检测到本地登录邮箱';
  const tags = [];
  if (agy.tier?.name) tags.push(`<span class="badge ok">${escapeHtml(agy.tier.name)}</span>`);
  tags.push(`<span class="badge">${gatewayOnline ? (isOnline ? 'agy 在线' : 'agy 未连接') : '网关离线'}</span>`);
  els.accountTags.innerHTML = tags.join('');

  if (!gatewayOnline) {
    showError('与电脑端连接已断开，正在尝试重新连接...');
  } else {
    showError(agy.error || '');
  }

  const visibleConfigs = (agy.configOptions || []).filter((c) => c.id !== 'mode');
  els.modelTrigger.disabled = !gatewayOnline || !isOnline || busy || !visibleConfigs.length;
  if (isOnline && visibleConfigs.length) {
    els.modelLabel.textContent = getConfigValueLabel(visibleConfigs, 'model') || 'Antigravity';
    els.thoughtLabel.textContent = getConfigValueLabel(visibleConfigs, 'thought_level');
  } else {
    els.modelLabel.textContent = '未连接模型';
    els.thoughtLabel.textContent = '';
  }

  const policy = agy.approvalPolicy === 'turbo' ? 'turbo' : 'ask';
  els.approvalTrigger.disabled = !gatewayOnline;
  els.approvalTrigger.className = policy === 'turbo' ? 'approval-trigger turbo' : 'approval-trigger';
  els.approvalIcon.innerHTML = policy === 'turbo' ? SHIELD_TURBO_SVG : SHIELD_ASK_SVG;
  els.approvalLabel.textContent = policy === 'turbo' ? 'Turbo' : '审批';
  for (const optBtn of els.approvalPopover.querySelectorAll('.approval-option')) {
    const isSelected = optBtn.dataset.policy === policy;
    optBtn.classList.toggle('active', isSelected);
  }

  renderConfigSheet(agy.configOptions);
  renderSettings(agy);
  renderSidebar(agy, isOnline);
  timeline.renderMessages(agy, isOnline);
  renderPermissions(agy.pendingPermissions);
  renderQueue(agy.queuedPrompts);
  updateSendButton();
}

function renderSettings(agy) {
  const st = agy.status;
  const isOnline = st === 'connected' || st === 'busy';
  const isConnecting = st === 'connecting';

  els.sidebarAcpDot.className = 'status-dot' +
    (st === 'busy' ? ' busy' : st === 'connected' ? ' online' : st === 'error' ? ' error' : '');
  els.sidebarAcpText.textContent = !gatewayOnline ? '网关离线'
    : st === 'busy' ? '运行中'
    : st === 'connected' ? '已连接'
    : isConnecting ? '连接中'
    : st === 'error' ? '异常'
    : '未连接';

  els.settingsAcpDesc.textContent = !gatewayOnline ? '当前与电脑端网关断开，恢复后可操作'
    : st === 'busy' ? '已连接 · 正在生成回复，断开将中止当前任务'
    : st === 'connected' ? '已连接 · 可随时断开释放本机 ACP 进程'
    : isConnecting ? '正在建立本机 ACP 连接...'
    : st === 'error' ? '连接异常 · 点击重新连接 Antigravity'
    : '未连接 · 点击启动并连接本机 Antigravity';

  els.settingsAcpBtn.disabled = !gatewayOnline || isConnecting || acpBusyAction;
  els.settingsAcpBtn.className = 'setting-action-btn ' + (isOnline ? 'disconnect' : 'connect');
  els.settingsAcpBtn.textContent = acpBusyAction ? (isOnline ? '断开中...' : '连接中...')
    : isConnecting ? '连接中...'
    : isOnline ? '断开连接'
    : '连接';

  if (!savingSettings) {
    els.defaultTurboToggle.checked = agy.defaultApprovalPolicy === 'turbo';
  }
  els.defaultTurboToggle.disabled = !gatewayOnline || savingSettings;
}

async function doConnect() {
  try {
    showError('');
    await api('/api/agents/agy/connect', {});
  } catch (e) {
    showError(e.message);
  }
}

async function doDisconnect() {
  try {
    showError('');
    await api('/api/agents/agy/disconnect', {});
  } catch (e) {
    showError(e.message);
  }
}

async function doSend() {
  const st = snapshot?.agy.status;
  if (submitting || !gatewayOnline || (st !== 'connected' && st !== 'busy')) return;
  const draft = els.promptInput.value;
  const text = draft.trim();
  const files = drafts.slice();
  if ((!text && !files.length) || files.some(d => !d.id)) return;
  const sessionId = snapshot.agy.sessionId;
  for (const file of files) file.remove.disabled = true;
  submitting = true;
  updateSendButton();
  try {
    const payload = { text, sessionId };
    if (files.length) payload.attachmentIds = files.map(d => d.id);
    if (!await api('/api/chat/prompt', payload)) return;
    for (const file of files) forgetDraft(file);
    if (snapshot?.agy.sessionId !== sessionId) return;
    if (els.promptInput.value === draft) {
      els.promptInput.value = '';
      els.promptInput.style.height = 'auto';
    }
    requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  } catch (e) {
    if (e.code === 'ATTACHMENT_EXPIRED') {
      for (const file of files) {
        if (e.expiredIds?.length && !e.expiredIds.includes(file.id)) continue;
        file.id = null;
        file.retry.hidden = false;
        file.status.textContent = '已过期 · 点击重试';
      }
    }
    showError(e.message);
  } finally {
    for (const file of files) file.remove.disabled = false;
    submitting = false;
    updateSendButton();
  }
}

els.applyCwdBtn.onclick = async () => {
  const cwd = els.cwdInput.value.trim();
  if (!cwd) return;
  try {
    await api('/api/projects/add', { cwd, switchNow: true });
    els.cwdInput.value = '';
    closeDrawer();
  } catch (e) {
    showError(e.message);
  }
};

els.stopBtn.onclick = () => {
  if (gatewayOnline && snapshot?.agy.status === 'busy') {
    api('/api/chat/cancel', { turnId: snapshot.agy.activeTurnId }).catch(e => showError(e.message));
  }
};
els.sendBtn.onclick = () => {
  doSend();
};
els.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!els.sendBtn.disabled) doSend();
  }
});
els.promptInput.addEventListener('input', () => {
  els.promptInput.style.height = 'auto';
  els.promptInput.style.height = Math.min(els.promptInput.scrollHeight, 120) + 'px';
  updateSendButton();
});

els.pairBtn.onclick = async () => {
  const token = els.tokenInput.value.trim();
  if (!token) return;
  els.authErr.hidden = true;
  try {
    if (!await api('/api/auth/pair', { token })) return;
    ++authGen;
    authRequired = false;
    els.tokenInput.value = '';
    els.authOverlay.classList.remove('show');
    checkOnlineAndSync(true);
  } catch (e) {
    els.authErr.textContent = e.message;
    els.authErr.hidden = false;
  }
};

// OnShow / Foreground online check + auto-reconnect
let lastActivity = 0;
let retryRequested = false;
let authRequired = false;

function acceptSnapshot(next) {
  if (!next || (snapshot && next.instanceId === snapshot.instanceId && next.revision <= snapshot.revision)) return;
  if (snapshot && (next.instanceId !== snapshot.instanceId || next.agy.sessionId !== snapshot.agy.sessionId)) {
    resetAttachments();
  }
  snapshot = next;
  render();
}

function retireSocket() {
  const old = ws;
  ws = null;
  if (old) try { old.close(); } catch {}
}

function requirePairing() {
  ++authGen;
  resetAttachments();
  for (const controller of pendingRequests) controller.abort();
  authRequired = true;
  clearTimeout(reconnectTimer);
  retireSocket();
  snapshot = null;
  timeline.clear();
  els.permTray.replaceChildren();
  els.queueTray.replaceChildren();
  els.queueTray.hidden = true;
  els.projectTree.replaceChildren();
  els.configSheetBody.replaceChildren();
  lastSidebarKey = lastPermKey = lastConfigKey = lastQueueKey = '';
  els.accountPopover.classList.remove('show');
  els.approvalPopover.classList.remove('show');
  closeDrawer();
  closeSheet();
  closeSettings();
  els.authOverlay.classList.add('show');
}

function retry(delay = 2000) {
  clearTimeout(reconnectTimer);
  if (!authRequired) reconnectTimer = setTimeout(() => checkOnlineAndSync(true), delay);
}

function openWs(force = false) {
  if (!force && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  retireSocket();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(proto + '//' + location.host + '/ws');
  ws = socket;
  lastActivity = Date.now();
  socket.onopen = () => {
    if (socket !== ws) return;
    lastActivity = Date.now();
    gatewayOnline = true;
    if (snapshot) render();
  };
  socket.onmessage = ev => {
    if (socket !== ws) return;
    lastActivity = Date.now();
    try {
      const msg = JSON.parse(ev.data);
      if (msg.snapshot) {
        gatewayOnline = true;
        acceptSnapshot(msg.snapshot);
      }
    } catch {}
  };
  socket.onclose = ev => {
    if (socket !== ws) return;
    ws = null;
    gatewayOnline = false;
    if (ev.code === 4001) return requirePairing();
    if (snapshot) render();
    retry();
  };
  socket.onerror = () => {
    if (socket === ws) {
      try { socket.close(); } catch {}
    }
  };
}

async function checkOnlineAndSync(forceReconnect = false) {
  if (authRequired) return;
  if (checkingOnline) {
    retryRequested ||= forceReconnect;
    return;
  }
  checkingOnline = true;
  clearTimeout(reconnectTimer);
  const previous = snapshot;
  try {
    const res = await api('/api/state');
    if (!res || authRequired) return;
    gatewayOnline = true;
    if (snapshot === previous || snapshot?.instanceId === res.snapshot.instanceId) {
      if (snapshot && snapshot.instanceId !== res.snapshot.instanceId) retireSocket();
      acceptSnapshot(res.snapshot);
    }
    openWs(forceReconnect || Date.now() - lastActivity > 40_000);
  } catch (err) {
    if (authRequired) return;
    gatewayOnline = false;
    if (snapshot) render();
    else {
      els.tierBtn.textContent = '离线';
      showError('无法连接到电脑端 Agy Desk 网关，正在重试...');
    }
    retry(2500);
  } finally {
    checkingOnline = false;
    if (retryRequested) {
      retryRequested = false;
      checkOnlineAndSync(true);
    }
  }
}

setInterval(() => {
  if (document.visibilityState === 'visible' && ws && Date.now() - lastActivity > 40_000) {
    retireSocket();
    checkOnlineAndSync(true);
  }
}, 10_000);
setInterval(() => {
  timeline.refreshTimes();
  if (snapshot) renderSidebar(snapshot.agy, snapshot.agy.status === 'connected' || snapshot.agy.status === 'busy');
}, 30_000);

// Trigger immediate online check whenever page returns to foreground (onshow)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    syncViewport();
    checkOnlineAndSync(true);
  }
});
window.addEventListener('pageshow', e => {
  syncViewport();
  checkOnlineAndSync(e.persisted);
});
window.addEventListener('focus', () => {
  checkOnlineAndSync(false);
});
window.addEventListener('online', () => {
  checkOnlineAndSync(true);
});
window.addEventListener('offline', () => {
  gatewayOnline = false;
  if (snapshot) render();
  else showError('手机网络已断开');
});

checkOnlineAndSync(true);
