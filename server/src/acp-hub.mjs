import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { childEnvironment } from './discovery.mjs';
import { attachmentKind, safeBasename } from './attachments.mjs';
import * as acp from '@agentclientprotocol/sdk';

export function normalizeWinPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  try {
    if (/%[0-9A-Fa-f]{2}/.test(s)) s = decodeURIComponent(s);
  } catch {
    // keep raw if malformed percent sequence
  }
  if (/^\/[A-Za-z]:/.test(s)) {
    s = s.slice(1);
  }
  s = path.resolve(s);
  if (s.length > 3 && (s.endsWith('\\') || s.endsWith('/'))) {
    s = s.slice(0, -1);
  }
  return s;
}

function pathKey(p) {
  const n = normalizeWinPath(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function formatPreview(val, maxLen = 4000) {
  if (val === undefined || val === null) return '';
  let str = '';
  if (typeof val === 'string') {
    str = val;
  } else {
    try {
      str = JSON.stringify(val, null, 2);
    } catch {
      str = String(val);
    }
  }
  str = str.trim();
  if (!str) return '';
  return str.length > maxLen ? `${str.slice(0, maxLen)}\n...（已截断，共 ${str.length} 字符）` : str;
}

function extractToolContentPreview(contentList, maxLen = 4000) {
  if (!Array.isArray(contentList) || contentList.length === 0) return '';
  const chunks = [];
  for (const item of contentList) {
    if (!item) continue;
    if (item.type === 'content' && item.content?.type === 'text' && item.content.text) {
      chunks.push(item.content.text);
    } else if (item.type === 'diff') {
      const header = item.path ? `[diff] ${item.path}` : '[diff]';
      const oldT = item.oldText ? `- ${String(item.oldText).slice(0, 400)}` : '';
      const newT = item.newText ? `+ ${String(item.newText).slice(0, 800)}` : '';
      chunks.push([header, oldT, newT].filter(Boolean).join('\n'));
    } else if (item.type === 'text' && item.text) {
      chunks.push(item.text);
    }
  }
  return formatPreview(chunks.join('\n\n'), maxLen);
}

function folderLabel(p) {
  const n = normalizeWinPath(p);
  const base = path.basename(n);
  return base || n;
}

const MAX_TEXT = 128_000;
const MAX_QUEUE_BYTES = 256 * 1024;
const conflict = message => Object.assign(new Error(message), { status: 409 });

function replayAttachment(content) {
  const source = content.resource || content;
  const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(source.mimeType) && source.mimeType.length <= 100
    ? source.mimeType : 'application/octet-stream';
  const kind = ['image', 'audio'].includes(content.type) ? content.type : attachmentKind(mimeType);
  let name = source.name;
  if (!name && source.uri?.startsWith('file:')) {
    try { name = decodeURIComponent(new URL(source.uri).pathname.split('/').pop()); } catch {}
  }
  const fallback = { image: '图片', audio: '音频', pdf: 'PDF', text: '文本' }[kind] || '文件';
  return { id: crypto.randomUUID(), name: safeBasename(name || fallback), mimeType, kind,
    size: Number.isSafeInteger(source.size) && source.size >= 0 ? source.size : null };
}

function normalizeOptions(options = []) {
  return (options || []).filter(c => Array.isArray(c.options)).map(c => ({
    ...c, options: c.options.flatMap(o => Array.isArray(o.options) ? o.options : [o])
      .filter(o => typeof o.value === 'string'),
  }));
}

export function pickAutoAllowOption(options) {
  if (!Array.isArray(options)) return null;
  return options.find(o => typeof o?.optionId === 'string' && o.optionId &&
    String(o.kind || '').toLowerCase() === 'allow_once')?.optionId ?? null;
}

function tokenStat(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error('OAuth 凭据必须是普通文件');
  return stat;
}

function tokenAccount(file) {
  const raw = fs.readFileSync(file, 'utf8');
  let email;
  try { email = JSON.parse(raw)?.id_token_email; }
  catch { throw new Error('OAuth 凭据格式无效'); } // Parser errors can contain token fragments.
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function replaceToken(from, to, source, destination) {
  const tmp = `${to}.${crypto.randomUUID()}.tmp`;
  try {
    fs.linkSync(from, tmp);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
  }
  try {
    // Do not publish a stale link after a concurrent sign-in or refresh.
    for (const [file, previous] of [[from, source], [to, destination]]) {
      const current = tokenStat(file);
      if (current?.dev !== previous?.dev || current?.ino !== previous?.ino || current?.mtimeNs !== previous?.mtimeNs) {
        throw conflict('OAuth 凭据已变更，请重试');
      }
    }
    fs.renameSync(tmp, to);
  } catch (err) {
    fs.unlinkSync(tmp);
    throw err;
  }
}

class SessionBuffer extends EventEmitter {
  constructor() {
    super();
    this.messages = [];
    this.configOptions = [];
    this.activeAssistantMsgId = null;
    this.status = 'replaying';
    this.sizes = new WeakMap();
  }

  emitChange() {} // Staged replay stays private.

  truncated(msg) {
    if (msg.truncated) return;
    msg.truncated = true;
    this.emitChange('update');
  }

  trimHistory() {
    let bytes = 0;
    for (let i = this.messages.length - 1; i >= 0; --i) {
      const msg = this.messages[i];
      let size = this.sizes.get(msg);
      if (size === undefined) {
        size = Buffer.byteLength(JSON.stringify(msg));
        if (!msg.streaming && msg.role === 'assistant' && msg.id !== this.activeAssistantMsgId) this.sizes.set(msg, size);
      }
      bytes += size;
      if (i < this.messages.length - 2 && (bytes > 2_000_000 || this.messages.length - i > 120)) {
        this.messages.splice(0, i + 1);
        break;
      }
    }
  }

  finalizeOpenThoughts(msg) {
    if (!msg?.blocks) return;
    const now = Date.now();
    for (const b of msg.blocks) {
      if (b.type === 'thought' && !b.finishedAt) {
        b.finishedAt = now;
      }
    }
  }

  getActiveAssistantMessage() {
    if (this.activeAssistantMsgId) {
      const found = this.messages.find((m) => m.id === this.activeAssistantMsgId);
      if (found) return found;
    }
    const msg = {
      id: crypto.randomUUID(),
      role: 'assistant',
      text: '',
      blocks: [],
      streaming: this.status === 'busy',
      stopReason: null,
      createdAt: Date.now(),
    };
    this.messages.push(msg);
    this.activeAssistantMsgId = msg.id;
    return msg;
  }

  applyUpdate(update) {
    if (!update) return;

    const kind = update.sessionUpdate;

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.configOptions = normalizeOptions(update.configOptions);
      this.emitChange('config_changed');
      return;
    }

    if (kind === 'current_mode_update' && update.currentModeId) {
      const modeOpt = this.configOptions.find((c) => c.id === 'mode');
      if (modeOpt) modeOpt.currentValue = update.currentModeId;
      this.emitChange('config_changed');
      return;
    }

    if (kind === 'session_info_update' && update.title) {
      this.sessionTitle = update.title.slice(0, 256);
      this.emitChange('session_info');
      return;
    }

    if (kind === 'user_message_chunk') {
      const { content, messageId } = update;
      if (!['text', 'image', 'audio', 'resource', 'resource_link'].includes(content?.type)) return;
      if (content.type === 'text' && !content.text) return;
      let msg = this.messages.at(-1);
      if (msg?.role !== 'user' || !msg.replayed || (messageId && messageId !== this.replayUserId)) {
        msg = { id: crypto.randomUUID(), role: 'user', text: '', blocks: [], attachments: [],
          replayed: true, createdAt: Date.now() };
        this.messages.push(msg);
        this.replayUserId = messageId;
      }
      if (content.type === 'text') msg.text += content.text.slice(0, MAX_TEXT - msg.text.length);
      else if (msg.attachments.length < 5) msg.attachments.push(replayAttachment(content));
      this.activeAssistantMsgId = null;
      this.trimHistory();
      this.emitChange('update');
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = update.content?.type === 'text' ? update.content.text : '';
      if (text) {
        const msg = this.getActiveAssistantMessage();
        this.finalizeOpenThoughts(msg);
        if (msg.blocks.length >= 128 || msg.text.length >= MAX_TEXT) return this.truncated(msg);
        const chunk = text.slice(0, MAX_TEXT - msg.text.length);
        if (chunk.length !== text.length) this.truncated(msg);
        msg.text += chunk;
        const lastBlock = msg.blocks[msg.blocks.length - 1];
        if (lastBlock && lastBlock.type === 'text') {
          lastBlock.text += chunk;
        } else {
          msg.blocks.push({
            id: crypto.randomUUID(),
            type: 'text',
            text: chunk,
          });
        }
        this.emitChange('update');
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const text = update.content?.type === 'text' ? update.content.text : '';
      if (text) {
        const msg = this.getActiveAssistantMessage();
        const lastBlock = msg.blocks[msg.blocks.length - 1];
        const remaining = 64000 - msg.blocks.reduce((sum, b) => sum + (b.type === 'thought' ? b.text.length : 0), 0);
        if (remaining <= 0 || msg.blocks.length >= 128) return this.truncated(msg);
        const thought = text.slice(0, remaining);
        if (thought.length !== text.length) this.truncated(msg);
        if (lastBlock && lastBlock.type === 'thought') {
          lastBlock.text += thought;
        } else {
          msg.blocks.push({
            id: crypto.randomUUID(),
            type: 'thought',
            text: thought,
            startedAt: Date.now(),
            finishedAt: null,
          });
        }
        this.emitChange('update');
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(update.entries)) {
      const msg = this.getActiveAssistantMessage();
      let planBlock = msg.blocks.find((b) => b.type === 'plan');
      const entries = update.entries.slice(0, 100).map((e) => ({
        content: (e.content || '').slice(0, 512),
        status: e.status || 'pending',
      }));
      if (!planBlock) {
        planBlock = { id: 'plan-' + msg.id, type: 'plan', entries };
        msg.blocks.push(planBlock);
      } else {
        planBlock.entries = entries;
      }
      this.emitChange('update');
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const msg = this.getActiveAssistantMessage();
      this.finalizeOpenThoughts(msg);
      const toolId = update.toolCallId || crypto.randomUUID();
      let block = msg.blocks.find((b) => b.type === 'tool' && b.id === toolId);
      if (!block && msg.blocks.length >= 128) return this.truncated(msg);
      if (!block) {
        block = {
          id: toolId,
          type: 'tool',
          title: (update.title || update.name || '工具调用').slice(0, 512),
          name: update.name || '',
          kind: update.kind || 'other',
          status: update.status || 'pending',
          locations: [],
          inputPreview: '',
          outputPreview: '',
          startedAt: Date.now(),
          finishedAt: null,
        };
        msg.blocks.push(block);
      }
      if (update.title) block.title = update.title.slice(0, 512);
      if (update.name) block.name = update.name.slice(0, 256);
      if (update.kind) block.kind = update.kind;
      if (update.status) {
        block.status = update.status;
        if ((update.status === 'completed' || update.status === 'failed') && !block.finishedAt) {
          block.finishedAt = Date.now();
        }
      }
      if (Array.isArray(update.locations)) {
        block.locations = update.locations.slice(0, 8)
          .map((loc) => (loc?.path ? `${loc.path}${loc.line ? ':' + loc.line : ''}` : ''))
          .filter(Boolean).map(loc => loc.slice(0, 512));
      }
      if (update.rawInput !== undefined && update.rawInput !== null) {
        block.inputPreview = formatPreview(update.rawInput, 3000);
      }
      const contentPrev = extractToolContentPreview(update.content, 4000);
      if (contentPrev) {
        block.outputPreview = contentPrev;
      } else if (update.rawOutput !== undefined && update.rawOutput !== null) {
        block.outputPreview = formatPreview(update.rawOutput, 4000);
      }
      this.emitChange('update');
    }
  }
}

export class AgyAcpHub extends SessionBuffer {
  constructor({ defaultCwd, appDataDirName = 'agy-desk', isolatedDataPath = null, attachments = null }) {
    super();
    this.attachments = attachments;
    this.generation = 0;
    this.listSequence = 0;
    this.transitioning = false;
    this.replay = null;
    this.turn = null;
    this.defaultCwd = normalizeWinPath(defaultCwd);
    this.appDataDirName = appDataDirName;
    this.geminiRoot = path.join(os.homedir(), '.gemini');
    this.isolatedDataPath = isolatedDataPath || path.join(this.geminiRoot, appDataDirName);
    this.projectsFile = path.join(this.isolatedDataPath, 'agy-desk-projects.json');
    this.archivedFile = path.join(this.isolatedDataPath, 'agy-desk-archived.json');
    this.settingsFile = path.join(this.isolatedDataPath, 'agy-desk-settings.json');

    this.pinnedProjects = this.loadPinnedProjects();
    this.archivedSessionIds = this.loadArchivedSessionIds();
    this.defaultApprovalPolicy = this.loadSettings().defaultApprovalPolicy;
    this.cwd = this.pinnedProjects[0] || this.defaultCwd;
    this.status = 'disconnected'; // disconnected | connecting | connected | busy | error
    this.error = null;
    this.agentInfo = null;
    this.capabilities = null;
    this.tier = null;
    this.sessionId = null;
    this.sessionTitle = '新对话';
    this.sessions = [];
    this.approvalPolicy = this.defaultApprovalPolicy; // ask | turbo
    this.queuedPrompts = [];
    this.pendingPermissions = new Map();
    this.child = null;
    this.connection = null;
  }

  ensureIsolatedDataDir() {
    const targetToken = path.join(this.isolatedDataPath, 'antigravity-oauth-token');
    const sourceToken = path.join(this.geminiRoot, 'antigravity-cli', 'antigravity-oauth-token');
    for (const dir of [this.geminiRoot, path.dirname(sourceToken), this.isolatedDataPath]) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('OAuth 凭据目录不能是符号链接或联接点');
      }
    }
    fs.mkdirSync(this.isolatedDataPath, { recursive: true });
    const src = tokenStat(sourceToken);
    const dst = tokenStat(targetToken);
    this.accountExpiry = 0;
    if (!src) {
      if (dst) fs.unlinkSync(targetToken);
      return;
    }
    if (dst && src.dev === dst.dev && src.ino === dst.ino) return;
    if (dst) {
      const account = tokenAccount(sourceToken);
      const deskAccount = tokenAccount(targetToken);
      if (account && account === deskAccount && dst.mtimeNs > src.mtimeNs) {
        return replaceToken(targetToken, sourceToken, dst, src);
      }
    }
    replaceToken(sourceToken, targetToken, src, dst);
  }

  loadPinnedProjects() {
    try {
      if (fs.existsSync(this.projectsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.projectsFile, 'utf8'));
        if (Array.isArray(parsed)) {
          const valid = [];
          const seen = new Set();
          for (const item of parsed) {
            const norm = normalizeWinPath(item);
            const key = pathKey(norm);
            if (norm && !seen.has(key) && fs.existsSync(norm)) {
              seen.add(key);
              valid.push(norm);
            }
          }
          if (valid.length) return valid;
        }
      }
    } catch {
      // fallback to defaultCwd
    }
    return [this.defaultCwd];
  }

  savePinnedProjects() {
    try {
      fs.mkdirSync(this.isolatedDataPath, { recursive: true });
      fs.writeFileSync(this.projectsFile, JSON.stringify(this.pinnedProjects, null, 2), 'utf8');
    } catch {
      // ignore persistence failure
    }
  }

  loadArchivedSessionIds() {
    try {
      if (fs.existsSync(this.archivedFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.archivedFile, 'utf8'));
        if (Array.isArray(parsed)) {
          return new Set(parsed.filter((id) => typeof id === 'string' && id));
        }
      }
    } catch {
      // ignore corrupt archive file
    }
    return new Set();
  }

  saveArchivedSessionIds() {
    fs.mkdirSync(this.isolatedDataPath, { recursive: true });
    const tmp = `${this.archivedFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify([...this.archivedSessionIds], null, 2), 'utf8');
    fs.renameSync(tmp, this.archivedFile);
  }

  loadSettings() {
    try {
      if (fs.existsSync(this.settingsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          return {
            defaultApprovalPolicy: parsed.defaultApprovalPolicy === 'turbo' ? 'turbo' : 'ask',
          };
        }
      }
    } catch {
      // ignore corrupt settings file
    }
    return { defaultApprovalPolicy: 'ask' };
  }

  saveSettings(data = { defaultApprovalPolicy: this.defaultApprovalPolicy }) {
    fs.mkdirSync(this.isolatedDataPath, { recursive: true });
    const tmp = `${this.settingsFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, this.settingsFile);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  setDefaultApprovalPolicy(policy) {
    if (policy !== 'ask' && policy !== 'turbo') {
      throw Object.assign(new Error('无效的默认授权模式'), { status: 400 });
    }
    const defaultChanged = this.defaultApprovalPolicy !== policy;
    const liveChanged = this.approvalPolicy !== policy;
    this.saveSettings({ defaultApprovalPolicy: policy });
    this.defaultApprovalPolicy = policy;
    if (liveChanged || (policy === 'turbo' && this.pendingPermissions.size > 0)) {
      return this.setApprovalPolicy(policy);
    }
    if (defaultChanged) this.emitChange('config_changed');
    return this.snapshot();
  }

  archiveSession(sessionId, archived = true) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw Object.assign(new Error('无效的会话 ID'), { status: 400 });
    }
    if (archived && this.turn && this.turn.sessionId === sessionId) {
      throw conflict('正在运行的会话暂不可归档');
    }
    if (archived) this.archivedSessionIds.add(sessionId);
    else this.archivedSessionIds.delete(sessionId);
    this.saveArchivedSessionIds();
    this.emitChange('sessions');
    return this.snapshot();
  }

  addProject(cwd, notify = true) {
    const resolved = this.resolveWorkingDir(cwd);
    const key = pathKey(resolved);
    if (!this.pinnedProjects.some((p) => pathKey(p) === key)) {
      this.pinnedProjects.unshift(resolved);
      this.savePinnedProjects();
    }
    if (notify) this.emitChange('projects_changed');
    return resolved;
  }

  removeProject(cwd) {
    const key = pathKey(cwd);
    this.pinnedProjects = this.pinnedProjects.filter((p) => pathKey(p) !== key);
    if (this.pinnedProjects.length === 0) {
      this.pinnedProjects.push(this.defaultCwd);
    }
    this.savePinnedProjects();
    this.emitChange('projects_changed');
    return this.snapshot();
  }

  buildProjectsTree() {
    const map = new Map();
    const ensureGroup = (cwdPath, pinned = false) => {
      const norm = normalizeWinPath(cwdPath);
      const key = pathKey(norm);
      if (!map.has(key)) {
        map.set(key, {
          cwd: norm,
          name: folderLabel(norm),
          pinned,
          active: key === pathKey(this.cwd),
          sessions: [],
        });
      } else if (pinned) {
        map.get(key).pinned = true;
      }
      return map.get(key);
    };

    for (const p of this.pinnedProjects) {
      ensureGroup(p, true);
    }
    ensureGroup(this.cwd, true);

    for (const s of this.sessions) {
      if (this.archivedSessionIds.has(s.sessionId)) continue;
      const group = ensureGroup(s.cwd || this.cwd, false);
      group.sessions.push(s);
    }

    // Ensure a newly created active session is visible immediately (e.g. to show its running spinner).
    if (this.sessionId && !this.archivedSessionIds.has(this.sessionId)) {
      const activeGroup = ensureGroup(this.cwd, true);
      if (!activeGroup.sessions.some((s) => s.sessionId === this.sessionId)) {
        activeGroup.sessions.unshift({
          sessionId: this.sessionId,
          title: this.sessionTitle || '新对话',
          cwd: this.cwd,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    const groups = Array.from(map.values());
    groups.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      const aLatest = a.sessions[0]?.updatedAt || '';
      const bLatest = b.sessions[0]?.updatedAt || '';
      if (aLatest !== bLatest) return bLatest.localeCompare(aLatest);
      return a.name.localeCompare(b.name);
    });
    return groups;
  }

  buildArchivedSessions() {
    const items = this.sessions
      .filter((s) => this.archivedSessionIds.has(s.sessionId))
      .map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        cwd: s.cwd,
        projectName: folderLabel(s.cwd || this.cwd),
        updatedAt: s.updatedAt || '',
      }));
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return items;
  }

  readAccountProfile() {
    if (!this.accountExpiry || Date.now() >= this.accountExpiry) {
      this.accountExpiry = Date.now() + 15_000;
      this.account = this.loadAccountProfile();
    }
    return this.account;
  }

  loadAccountProfile() {
    try {
      const tokenPath = path.join(this.isolatedDataPath, 'antigravity-oauth-token');
      const fallbackPath = path.join(this.geminiRoot, 'antigravity-cli', 'antigravity-oauth-token');
      const filePath = fs.existsSync(tokenPath) ? tokenPath : fallbackPath;
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const email = typeof parsed.id_token_email === 'string' ? parsed.id_token_email.trim() : '';
      if (!email) return null;
      const name = email.split('@')[0] || email;
      return {
        email,
        name,
        initial: name.slice(0, 1).toUpperCase(),
      };
    } catch {
      return null;
    }
  }

  snapshot() {
    const pc = this.capabilities?.promptCapabilities;
    const activeKey = pathKey(this.cwd);
    const activeSessions = this.sessions.filter((s) => pathKey(s.cwd) === activeKey);
    return {
      status: this.status,
      error: this.error,
      agentInfo: this.agentInfo,
      account: this.readAccountProfile(),
      tier: this.tier,
      appDataDir: this.isolatedDataPath,
      sessionId: this.sessionId,
      activeTurnId: this.turn?.id ?? null,
      sessionTitle: this.sessionTitle,
      cwd: this.cwd,
      configOptions: this.configOptions,
      promptCapabilities: {
        image: Boolean(pc?.image),
        audio: Boolean(pc?.audio),
        embeddedContext: Boolean(pc?.embeddedContext),
      },
      approvalPolicy: this.approvalPolicy,
      defaultApprovalPolicy: this.defaultApprovalPolicy,
      queuedPrompts: this.queuedPrompts.map(({ id, text, createdAt, attachments }) =>
        ({ id, text: text.slice(0, 240), createdAt, attachments })),
      sessions: activeSessions,
      projects: this.buildProjectsTree(),
      archivedSessions: this.buildArchivedSessions(),
      messages: this.messages,
      pendingPermissions: Array.from(this.pendingPermissions.values()).map((p) => ({
        id: p.id,
        sessionId: p.sessionId,
        title: p.title,
        kind: p.kind,
        rawInput: p.rawInput,
        options: p.options,
        createdAt: p.createdAt,
      })),
    };
  }

  emitChange(type = 'state') {
    this.emit('change', { type });
  }

  resolveWorkingDir(requestedCwd) {
    const raw = (requestedCwd || this.cwd || this.defaultCwd || '').trim();
    const candidate = normalizeWinPath(raw);
    if (!candidate || !fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
      if (requestedCwd) {
        throw new Error(`工作目录不存在：${requestedCwd}`);
      }
      return this.defaultCwd;
    }
    return candidate;
  }

  async transition(operation) {
    if (this.transitioning) throw conflict('会话正在切换，请稍后再试');
    this.transitioning = true;
    try { return await operation(); }
    finally { this.transitioning = false; }
  }

  requireSession() {
    if (!this.connection || !this.sessionId || this.status !== 'connected' || this.turn) {
      throw conflict('请先连接并等待当前操作结束');
    }
  }

  async request(method, params, timeout = 30_000) {
    const conn = this.connection;
    const generation = this.generation;
    const controller = new AbortController();
    let timer;
    try {
      const result = await Promise.race([
        conn.agent.request(method, params, { cancellationSignal: controller.signal, stopWaitingOnCancel: true }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error('ACP 请求超时'), { code: 'ACP_TIMEOUT', status: 504 }));
            controller.abort();
          }, timeout);
        }),
      ]);
      if (generation !== this.generation || conn !== this.connection) throw conflict('连接已失效');
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  connect(agyPath, cwd) {
    return this.transition(async () => {
      if (this.connection || this.child) throw conflict('已有连接');
      if (!agyPath) throw new Error('未在本机找到 agy.exe，请先安装并登录 Antigravity CLI');
      const target = this.resolveWorkingDir(cwd);
      this.ensureIsolatedDataDir();
      const generation = ++this.generation;
      this.status = 'connecting';
      this.error = null;
      this.emitChange();
      try {
        const child = spawn(agyPath, ['acp', '--app-data-dir', this.appDataDirName], {
          cwd: target, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: childEnvironment(),
        });
        this.child = child;
        const fail = msg => {
          if (generation === this.generation) this.cleanupRuntime(msg);
        };
        // Drain stderr without forwarding CLI diagnostics or credentials to remote clients.
        child.stderr.resume();
        for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
          stream.on('error', err => fail('agy 连接错误: ' + err.message));
        }
        child.on('exit', code => fail('agy 进程已退出 (code=' + code + ')'));
        const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
        const conn = acp.client({ name: 'agy-desk', version: '0.3.0' })
          .onNotification(acp.methods.client.session.update, ctx => this.handleSessionUpdate(ctx.params, generation))
          .onRequest(acp.methods.client.session.requestPermission,
            ctx => this.handlePermissionRequest(ctx.params, generation, ctx.signal))
          .connect(stream);
        this.connection = conn;
        conn.closed.then(() => fail('ACP 连接已关闭'));
        const init = await this.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {},
        });
        const res = await this.request(acp.methods.agent.session.new, { cwd: target, mcpServers: [] });
        this.agentInfo = init.agentInfo || { name: 'Antigravity' };
        this.capabilities = init.agentCapabilities || {};
        this.commitSession(target, res.sessionId, '新对话', res);
        return this.snapshot();
      } catch (err) {
        if (generation === this.generation) this.cleanupRuntime('连接 agy acp 失败: ' + err.message);
        throw err;
      }
    });
  }

  async refreshSessionsSafe() {
    if (!this.connection || !this.sessionId) return;
    const cwd = this.cwd;
    const session = this.sessionId;
    const seq = ++this.listSequence;
    try {
      const sessions = [];
      let cursor, page = 0;
      const seen = new Set();
      do {
        const res = await this.request(acp.methods.agent.session.list, { cwd, ...(cursor ? { cursor } : {}) }, 5000);
        if (seq !== this.listSequence || session !== this.sessionId || !Array.isArray(res?.sessions)) return;
        for (const s of res.sessions) {
          if (sessions.length >= 500 || seen.size >= 2000) break;
          if (typeof s.sessionId !== 'string' || seen.has(s.sessionId)) continue;
          seen.add(s.sessionId);
          if (pathKey(s.cwd || cwd) !== pathKey(cwd)) continue;
          sessions.push({ sessionId: s.sessionId, title: (s.title || s.sessionId.slice(0, 8)).slice(0, 256),
            cwd, updatedAt: s.updatedAt || '' });
        }
        if (!res.nextCursor || cursor === res.nextCursor || !res.sessions.length) break;
        cursor = res.nextCursor;
      } while (sessions.length < 500 && seen.size < 2000 && ++page < 20);
      sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      this.sessions = [...this.sessions.filter(s => pathKey(s.cwd) !== pathKey(cwd)), ...sessions.slice(0, 500)];
      this.emitChange('sessions');
    } catch {
      // Session listing is optional and must never hold up a completed prompt.
    }
  }

  setConfigOption(configId, value) {
    return this.transition(async () => {
      this.requireSession();
      const opt = this.configOptions.find(c => c.id === configId);
      if (!opt?.options.some(o => o.value === value)) throw new Error('无效的配置选项');
      const res = await this.request(acp.methods.agent.session.setConfigOption, {
        sessionId: this.sessionId, configId, value,
      });
      if (Array.isArray(res?.configOptions)) this.configOptions = normalizeOptions(res.configOptions);
      else opt.currentValue = value;
      this.emitChange('config_changed');
      return this.snapshot();
    });
  }

  commitSession(cwd, id, title, res, stage = {}) {
    this.addProject(cwd, false);
    this.clearQueue();
    if (id !== this.sessionId) this.attachments?.clearDrafts(this.sessionId);
    this.cwd = cwd;
    this.sessionId = id;
    this.sessionTitle = stage.sessionTitle || title;
    this.messages = stage.messages || [];
    this.activeAssistantMsgId = null;
    this.trimHistory();
    this.configOptions = normalizeOptions(res.configOptions ?? stage.configOptions);
    this.tier = res._meta?.antigravity?.tier ?? this.tier;
    this.status = 'connected';
    this.error = null;
    this.emitChange('session_changed');
    void this.refreshSessionsSafe();
  }

  newSession(cwd) {
    return this.transition(async () => {
      this.requireSession();
      const target = this.resolveWorkingDir(cwd);
      const res = await this.request(acp.methods.agent.session.new, { cwd: target, mcpServers: [] });
      this.commitSession(target, res.sessionId, '新对话', res);
      return this.snapshot();
    });
  }

  loadSession(sessionId, cwd, title) {
    return this.transition(async () => {
      this.requireSession();
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('无效的会话 ID');
      const target = this.resolveWorkingDir(cwd);
      const matched = this.sessions.find(s => s.sessionId === sessionId);
      // Replay notifications arrive before session/load resolves. Only publish on success.
      const stage = new SessionBuffer();
      this.replay = { sessionId, stage };
      try {
        const res = await this.request(acp.methods.agent.session.load, { sessionId, cwd: target, mcpServers: [] });
        this.commitSession(target, sessionId, typeof title === 'string' && title || matched?.title || sessionId.slice(0, 12), res, stage);
        return this.snapshot();
      } finally {
        this.replay = null;
      }
    });
  }

  removeQueuedPrompt(id) {
    if (typeof id !== 'string' || !id) return false;
    const index = this.queuedPrompts.findIndex(q => q.id === id);
    if (index < 0) return false;
    const [removed] = this.queuedPrompts.splice(index, 1);
    this.attachments?.release(removed.attachments);
    this.emitChange('queue_changed');
    return true;
  }

  clearQueue() {
    for (const q of this.queuedPrompts) this.attachments?.release(q.attachments);
    this.queuedPrompts = [];
  }

  startTurn(clean, attachments) {
    if (!this.messages.length && this.sessionTitle === '新对话') this.sessionTitle = (clean || attachments[0].name).slice(0, 24);
    const assistant = { id: crypto.randomUUID(), role: 'assistant', text: '', blocks: [],
      streaming: true, stopReason: null, createdAt: Date.now() };
    this.messages.push({ id: crypto.randomUUID(), role: 'user', text: clean, blocks: [], attachments, createdAt: Date.now() }, assistant);
    this.trimHistory();
    this.activeAssistantMsgId = assistant.id;
    this.turn = { id: crypto.randomUUID(), assistant, attachments, sessionId: this.sessionId, cancelling: false };
    this.status = 'busy';
    this.error = null;
    this.emitChange('prompt_started');
    return this.runTurn(this.turn, clean);
  }

  // Deliberately synchronous until the turn or queue entry has been reserved and published.
  sendPrompt(text, expectedSessionId, attachmentIds = []) {
    if (expectedSessionId !== undefined && expectedSessionId !== this.sessionId) throw conflict('会话已切换，请确认后再发送');
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!Array.isArray(attachmentIds) || attachmentIds.some(id => typeof id !== 'string' || !id)) {
      throw Object.assign(new Error('无效的附件列表'), { status: 400 });
    }
    if (!clean && !attachmentIds.length) throw Object.assign(new Error('请输入内容或添加附件'), { status: 400 });
    if (clean.length > MAX_TEXT) throw Object.assign(new Error('消息过长'), { status: 413 });
    if (this.transitioning) throw conflict('正在切换会话');
    if (!this.connection || !this.sessionId) throw conflict('请先连接 Antigravity');
    if (attachmentIds.length && !this.attachments) throw conflict('附件服务不可用');
    const claim = () => attachmentIds.length
      ? this.attachments.claim(attachmentIds, this.sessionId, this.capabilities?.promptCapabilities) : [];
    if (this.turn) {
      if (this.turn.cancelling) throw conflict('正在停止当前回复，请稍候');
      if (this.queuedPrompts.length >= 20) throw conflict('排队消息已达上限（20 条）');
      const bytes = Buffer.byteLength(clean);
      if (this.queuedPrompts.reduce((sum, q) => sum + q.bytes, bytes) > MAX_QUEUE_BYTES) {
        throw Object.assign(new Error('排队消息总大小不能超过 256 KiB'), { status: 413 });
      }
      this.queuedPrompts.push({ id: crypto.randomUUID(), text: clean, bytes, attachments: claim(), createdAt: Date.now() });
      this.emitChange('queue_changed');
      return Promise.resolve({ queued: true });
    }
    if (this.status !== 'connected') throw conflict('请先连接并等待当前操作结束');
    return this.startTurn(clean, claim());
  }

  async runTurn(turn, text) {
    const msg = turn.assistant;
    const connection = this.connection;
    try {
      const prompt = text ? [{ type: 'text', text }] : [];
      if (turn.attachments.length) {
        prompt.push(...await this.attachments.buildPromptBlocks(turn.attachments));
        if (turn !== this.turn || connection !== this.connection || !connection || turn.cancelling) {
          msg.stopReason = 'cancelled';
          return;
        }
      }
      turn.dispatched = true;
      const res = await this.request(acp.methods.agent.session.prompt, {
        sessionId: turn.sessionId, prompt,
      }, 30 * 60_000);
      if (turn !== this.turn) return;
      msg.stopReason = res?.stopReason || 'unknown';
    } catch (err) {
      if (turn !== this.turn) return;
      // A rejected ACP request can include parts of its original payload in the error.
      msg.error = !turn.dispatched ? '附件读取失败，请重新上传' :
        turn.attachments.length ? '发送附件失败，请检查文件格式或重试' : err.message;
      if (err.code === 'ACP_TIMEOUT') this.cleanupRuntime('生成超时，请重新连接');
    } finally {
      this.attachments?.release(turn.attachments, turn.dispatched);
      if (turn === this.turn) {
        clearTimeout(turn.timer);
        this.clearPermissions();
        this.finalizeOpenThoughts(msg);
        msg.streaming = false;
        this.activeAssistantMsgId = null;
        this.turn = null;
        this.status = 'connected';
        if (msg.error || msg.stopReason !== 'end_turn') this.clearQueue();
        this.trimHistory();
        this.emitChange(msg.error ? 'prompt_error' : 'prompt_finished');
        void this.refreshSessionsSafe();
        if (!turn.cancelling && !msg.error && msg.stopReason === 'end_turn' && this.connection &&
            this.sessionId === turn.sessionId && !this.transitioning && this.queuedPrompts.length > 0) {
          const next = this.queuedPrompts.shift();
          this.startTurn(next.text, next.attachments).catch(() => {});
        }
      }
    }
  }

  cancelTurn(expectedTurnId) {
    const turn = this.turn;
    if (expectedTurnId !== undefined && turn?.id !== expectedTurnId) throw conflict('当前回复已结束');
    if (!turn || turn.cancelling) return;
    turn.cancelling = true;
    this.clearQueue();
    this.clearPermissions();
    this.emitChange('cancelling');
    const recover = () => {
      if (this.turn === turn) this.cleanupRuntime('停止失败或超时，已断开，请重新连接');
    };
    turn.timer = setTimeout(recover, 8000);
    if (!turn.dispatched) return;
    try {
      Promise.resolve(this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: turn.sessionId })).catch(recover);
    } catch { recover(); }
  }

  handleSessionUpdate(params, generation) {
    if (generation !== this.generation || !this.connection || !params?.sessionId) return;
    if (this.replay) {
      if (params.sessionId === this.replay.sessionId) this.replay.stage.applyUpdate(params.update);
      return;
    }
    if (params.sessionId !== this.sessionId) return;
    const kind = params.update?.sessionUpdate;
    if (kind === 'user_message_chunk') return;
    if (!this.turn && !['config_option_update', 'current_mode_update', 'session_info_update'].includes(kind)) return;
    this.applyUpdate(params.update);
  }

  setApprovalPolicy(policy) {
    if (policy !== 'ask' && policy !== 'turbo') {
      throw Object.assign(new Error('无效的授权模式'), { status: 400 });
    }
    const changed = this.approvalPolicy !== policy;
    this.approvalPolicy = policy;
    if (policy === 'turbo' && this.pendingPermissions.size > 0) {
      let resolvedAny = false;
      for (const [id, entry] of [...this.pendingPermissions.entries()]) {
        const optionId = pickAutoAllowOption(entry.options);
        if (optionId) {
          this.pendingPermissions.delete(id);
          entry.resolve({ outcome: { outcome: 'selected', optionId } });
          resolvedAny = true;
        }
      }
      if (resolvedAny) this.emitChange('permission_resolved');
      else if (changed) this.emitChange('config_changed');
    } else if (changed) {
      this.emitChange('config_changed');
    }
    return this.snapshot();
  }

  handlePermissionRequest(params, generation, signal) {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (generation !== this.generation || !this.turn || this.turn.cancelling || signal?.aborted ||
        params?.sessionId !== this.sessionId || this.pendingPermissions.size >= 16) return cancelled;
    const options = (params.options || []).map(({ optionId, name, kind }) => ({ optionId, name, kind }));
    if (this.approvalPolicy === 'turbo') {
      const autoOptionId = pickAutoAllowOption(options);
      if (autoOptionId) {
        return { outcome: { outcome: 'selected', optionId: autoOptionId } };
      }
    }
    return new Promise(resolve => {
      const id = crypto.randomUUID();
      const tc = params.toolCall || {};
      const cancel = () => this.resolvePermission(id, null);
      const timer = setTimeout(cancel, 5 * 60_000);
      const entry = {
        id, sessionId: this.sessionId, title: tc.title || '需要确认操作权限', kind: tc.kind || 'other',
        rawInput: tc.rawInput == null ? null : formatPreview(tc.rawInput, 8000),
        options,
        createdAt: Date.now(),
        resolve: outcome => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          resolve(outcome);
        },
      };
      this.pendingPermissions.set(id, entry);
      signal?.addEventListener('abort', cancel, { once: true });
      this.emitChange('permission_requested');
    });
  }

  clearPermissions() {
    for (const entry of this.pendingPermissions.values()) entry.resolve({ outcome: { outcome: 'cancelled' } });
    this.pendingPermissions.clear();
  }

  resolvePermission(id, optionId) {
    const entry = this.pendingPermissions.get(id);
    if (!entry) return false;
    if (optionId !== null && !entry.options.some(o => o.optionId === optionId)) {
      throw Object.assign(new Error('无效的审批选项'), { status: 400 });
    }
    this.pendingPermissions.delete(id);
    entry.resolve({ outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
    this.emitChange('permission_resolved');
    return true;
  }

  disconnect() {
    return this.transition(() => {
      this.cleanupRuntime(null);
      return this.snapshot();
    });
  }

  cleanupRuntime(errorMessage) {
    ++this.generation;
    ++this.listSequence;
    clearTimeout(this.turn?.timer);
    if (this.turn) this.attachments?.release(this.turn.attachments, this.turn.dispatched);
    this.attachments?.clearDrafts(this.sessionId);
    this.turn = null;
    this.replay = null;
    this.clearQueue();
    this.clearPermissions();
    const { connection, child } = this;
    this.connection = null;
    this.child = null;
    try { connection?.close(); } catch {}
    try { child?.kill(); } catch {}
    this.sessionId = null;
    this.sessionTitle = '新对话';
    this.sessions = [];
    this.messages = [];
    this.configOptions = [];
    this.activeAssistantMsgId = null;
    this.agentInfo = null;
    this.capabilities = null;
    this.tier = null;
    this.status = errorMessage ? 'error' : 'disconnected';
    this.error = errorMessage;
    this.emitChange('disconnected');
  }
}
