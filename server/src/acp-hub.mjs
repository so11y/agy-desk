import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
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

export class AgyAcpHub extends EventEmitter {
  constructor({ defaultCwd, appDataDirName = 'agy-desk' }) {
    super();
    this.defaultCwd = normalizeWinPath(defaultCwd);
    this.appDataDirName = appDataDirName;
    this.geminiRoot = path.join(os.homedir(), '.gemini');
    this.isolatedDataPath = path.join(this.geminiRoot, appDataDirName);
    this.projectsFile = path.join(this.isolatedDataPath, 'agy-desk-projects.json');

    this.pinnedProjects = this.loadPinnedProjects();
    this.cwd = this.pinnedProjects[0] || this.defaultCwd;
    this.status = 'disconnected'; // disconnected | connecting | connected | busy | error
    this.error = null;
    this.agentInfo = null;
    this.capabilities = null;
    this.tier = null;
    this.sessionId = null;
    this.sessionTitle = '新对话';
    this.configOptions = [];
    this.sessions = [];
    this.messages = [];
    this.pendingPermissions = new Map();
    this.child = null;
    this.connection = null;
    this.activeAssistantMsgId = null;
    this.stderrLines = [];
  }

  ensureIsolatedDataDir() {
    fs.mkdirSync(this.isolatedDataPath, { recursive: true });
    // Copy ONLY the OAuth login token from antigravity-cli on first run so the user
    // gets a 100% clean isolated conversation history without needing to re-login.
    const targetToken = path.join(this.isolatedDataPath, 'antigravity-oauth-token');
    const sourceToken = path.join(this.geminiRoot, 'antigravity-cli', 'antigravity-oauth-token');
    if (!fs.existsSync(targetToken) && fs.existsSync(sourceToken)) {
      fs.copyFileSync(sourceToken, targetToken);
    }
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

  addProject(cwd) {
    const resolved = this.resolveWorkingDir(cwd);
    const key = pathKey(resolved);
    if (!this.pinnedProjects.some((p) => pathKey(p) === key)) {
      this.pinnedProjects.unshift(resolved);
      this.savePinnedProjects();
    }
    this.emitChange('projects_changed');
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
      const group = ensureGroup(s.cwd || this.cwd, false);
      group.sessions.push(s);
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

  readAccountProfile() {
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
      sessionTitle: this.sessionTitle,
      cwd: this.cwd,
      configOptions: this.configOptions,
      sessions: activeSessions,
      projects: this.buildProjectsTree(),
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

  emitChange(type = 'state', payload = null) {
    this.emit('change', { type, payload, state: this.snapshot() });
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

  applySessionMeta(res) {
    if (Array.isArray(res?.configOptions)) {
      this.configOptions = res.configOptions;
    }
    if (res?._meta?.antigravity?.tier) {
      this.tier = res._meta.antigravity.tier;
    }
  }

  async connect(agyPath, cwd) {
    if (!agyPath) {
      throw new Error('未在本机找到 agy.exe，请先安装并登录 Antigravity CLI');
    }
    if (this.status === 'connecting' || this.status === 'connected' || this.status === 'busy') {
      return this.snapshot();
    }

    this.ensureIsolatedDataDir();
    this.cwd = this.resolveWorkingDir(cwd);
    this.addProject(this.cwd);
    this.status = 'connecting';
    this.error = null;
    this.stderrLines = [];
    this.emitChange('state');

    try {
      const child = spawn(agyPath, ['acp', '--app-data-dir', this.appDataDirName], {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;

      child.stderr.on('data', (buf) => {
        const line = buf.toString('utf8').trim();
        if (line) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > 30) this.stderrLines.shift();
        }
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.cleanupRuntime(code ? `agy 进程已退出 (code=${code}, signal=${signal || 'none'})` : null);
        }
      });

      child.on('error', (err) => {
        if (this.child === child) {
          this.cleanupRuntime(`启动 agy 失败: ${err.message}`);
        }
      });

      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout),
      );

      const app = acp
        .client({ name: 'agy-desk', version: '0.3.0' })
        .onNotification(acp.methods.client.session.update, async (ctx) => {
          this.handleSessionUpdate(ctx.params);
        })
        .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
          return this.handlePermissionRequest(ctx.params);
        });

      const conn = app.connect(stream);
      this.connection = conn;

      const initRes = await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      });

      this.agentInfo = initRes.agentInfo || { name: 'Antigravity', version: '' };
      this.capabilities = initRes.agentCapabilities || {};

      const sessionRes = await conn.agent.request(acp.methods.agent.session.new, {
        cwd: this.cwd,
        mcpServers: [],
      });

      this.sessionId = sessionRes.sessionId;
      this.sessionTitle = '新对话';
      this.applySessionMeta(sessionRes);
      this.status = 'connected';
      this.error = null;

      await this.refreshSessionsSafe();
      this.emitChange('connected');
      return this.snapshot();
    } catch (err) {
      const detail = this.stderrLines.length ? ` (${this.stderrLines.slice(-2).join(' | ')})` : '';
      this.cleanupRuntime(`连接 agy acp 失败: ${err.message}${detail}`);
      throw new Error(this.error);
    }
  }

  async refreshSessionsSafe() {
    if (!this.connection) return;
    try {
      const res = await this.connection.agent.request(acp.methods.agent.session.list, {
        cwd: this.cwd,
      });
      if (Array.isArray(res?.sessions)) {
        const normalized = res.sessions.map((s) => ({
          sessionId: s.sessionId,
          title: s.title || s.sessionId.slice(0, 8),
          cwd: normalizeWinPath(s.cwd || this.cwd),
          updatedAt: s.updatedAt || '',
        }));
        normalized.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
        this.sessions = normalized.slice(0, 60);
      }
    } catch {
      // Optional capability
    }
  }

  async setConfigOption(configId, value) {
    if (!this.connection || !this.sessionId) {
      throw new Error('请先连接 Antigravity (agy)');
    }
    const res = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: this.sessionId,
      configId,
      value,
    });
    if (Array.isArray(res?.configOptions)) {
      this.configOptions = res.configOptions;
    } else {
      const opt = this.configOptions.find((c) => c.id === configId);
      if (opt) opt.currentValue = value;
    }
    this.emitChange('config_changed');
    return this.snapshot();
  }

  async newSession(cwd) {
    if (!this.connection) throw new Error('请先连接 Antigravity (agy)');
    if (this.status === 'busy') throw new Error('当前对话正在生成中，请先停止或等待完成');

    this.cwd = this.resolveWorkingDir(cwd);
    this.addProject(this.cwd);
    const res = await this.connection.agent.request(acp.methods.agent.session.new, {
      cwd: this.cwd,
      mcpServers: [],
    });
    this.sessionId = res.sessionId;
    this.sessionTitle = '新对话';
    this.applySessionMeta(res);
    this.messages = [];
    this.activeAssistantMsgId = null;
    await this.refreshSessionsSafe();
    this.emitChange('session_changed');
    return this.snapshot();
  }

  async loadSession(sessionId, cwd, title) {
    if (!this.connection) throw new Error('请先连接 Antigravity (agy)');
    if (this.status === 'busy') throw new Error('当前对话正在生成中，请先停止或等待完成');

    const targetCwd = this.resolveWorkingDir(cwd);
    this.messages = [];
    this.activeAssistantMsgId = null;
    const res = await this.connection.agent.request(acp.methods.agent.session.load, {
      sessionId,
      cwd: targetCwd,
      mcpServers: [],
    });
    this.sessionId = sessionId;
    this.cwd = targetCwd;
    const matched = this.sessions.find((s) => s.sessionId === sessionId);
    this.sessionTitle = title || matched?.title || sessionId.slice(0, 12);
    this.applySessionMeta(res);
    this.emitChange('session_changed');
    return this.snapshot();
  }

  async sendPrompt(text) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('请输入内容');
    if (!this.connection || !this.sessionId) {
      throw new Error('请先点击连接 Antigravity (agy)');
    }
    if (this.status === 'busy') {
      throw new Error('上一轮还在执行中，可以先点停止再发新消息');
    }

    if (this.messages.length === 0 && this.sessionTitle === '新对话') {
      this.sessionTitle = clean.slice(0, 24);
    }

    const userMsg = {
      id: crypto.randomUUID(),
      role: 'user',
      text: clean,
      blocks: [],
      createdAt: Date.now(),
    };
    const assistantMsg = {
      id: crypto.randomUUID(),
      role: 'assistant',
      text: '',
      blocks: [],
      streaming: true,
      stopReason: null,
      createdAt: Date.now(),
    };

    this.messages.push(userMsg, assistantMsg);
    this.activeAssistantMsgId = assistantMsg.id;
    this.status = 'busy';
    this.error = null;
    this.emitChange('prompt_started');

    try {
      const res = await this.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: clean }],
      });

      this.finalizeOpenThoughts(assistantMsg);
      assistantMsg.streaming = false;
      assistantMsg.stopReason = res?.stopReason || 'end_turn';
      this.activeAssistantMsgId = null;
      if (this.status === 'busy') this.status = 'connected';
      await this.refreshSessionsSafe();
      this.emitChange('prompt_finished');
      return { ok: true, stopReason: assistantMsg.stopReason };
    } catch (err) {
      this.finalizeOpenThoughts(assistantMsg);
      assistantMsg.streaming = false;
      assistantMsg.error = err.message;
      this.activeAssistantMsgId = null;
      if (this.status === 'busy') this.status = 'connected';
      this.emitChange('prompt_error');
      throw err;
    }
  }

  async cancelTurn() {
    if (!this.connection || !this.sessionId) return;
    try {
      await this.connection.agent.notify(acp.methods.agent.session.cancel, {
        sessionId: this.sessionId,
      });
    } catch {
      // ignore
    }
    for (const perm of this.pendingPermissions.values()) {
      perm.resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.pendingPermissions.clear();
    this.emitChange('cancelled');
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

  handleSessionUpdate(params) {
    const update = params?.update;
    if (!update) return;

    const kind = update.sessionUpdate;

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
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
      this.sessionTitle = update.title;
      this.emitChange('session_info');
      return;
    }

    if (kind === 'user_message_chunk') {
      const text = update.content?.type === 'text' ? update.content.text : '';
      if (text) {
        const last = this.messages[this.messages.length - 1];
        if (last && last.role === 'user' && last.replayed) {
          last.text += text;
        } else {
          this.messages.push({
            id: crypto.randomUUID(),
            role: 'user',
            text,
            blocks: [],
            replayed: true,
            createdAt: Date.now(),
          });
        }
        this.activeAssistantMsgId = null;
        this.emitChange('update');
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = update.content?.type === 'text' ? update.content.text : '';
      if (text) {
        const msg = this.getActiveAssistantMessage();
        this.finalizeOpenThoughts(msg);
        msg.text += text;
        const lastBlock = msg.blocks[msg.blocks.length - 1];
        if (lastBlock && lastBlock.type === 'text') {
          lastBlock.text += text;
        } else {
          msg.blocks.push({
            id: crypto.randomUUID(),
            type: 'text',
            text,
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
        if (lastBlock && lastBlock.type === 'thought') {
          lastBlock.text += text;
        } else {
          msg.blocks.push({
            id: crypto.randomUUID(),
            type: 'thought',
            text,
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
      const entries = update.entries.map((e) => ({
        content: e.content || '',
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
      if (!block) {
        block = {
          id: toolId,
          type: 'tool',
          title: update.title || update.name || '工具调用',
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
      if (update.title) block.title = update.title;
      if (update.name) block.name = update.name;
      if (update.kind) block.kind = update.kind;
      if (update.status) {
        block.status = update.status;
        if ((update.status === 'completed' || update.status === 'failed') && !block.finishedAt) {
          block.finishedAt = Date.now();
        }
      }
      if (Array.isArray(update.locations)) {
        block.locations = update.locations
          .map((loc) => (loc?.path ? `${loc.path}${loc.line ? ':' + loc.line : ''}` : ''))
          .filter(Boolean);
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

  handlePermissionRequest(params) {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const tc = params?.toolCall || {};
      const entry = {
        id,
        sessionId: params?.sessionId || this.sessionId,
        title: tc.title || '需要确认操作权限',
        kind: tc.kind || 'other',
        rawInput: tc.rawInput || null,
        options: Array.isArray(params?.options)
          ? params.options.map((o) => ({
              optionId: o.optionId,
              name: o.name,
              kind: o.kind,
            }))
          : [],
        createdAt: Date.now(),
        resolve,
      };
      this.pendingPermissions.set(id, entry);
      this.emitChange('permission_requested');
    });
  }

  resolvePermission(permId, optionId) {
    const entry = this.pendingPermissions.get(permId);
    if (!entry) return false;
    this.pendingPermissions.delete(permId);
    if (optionId) {
      entry.resolve({ outcome: { outcome: 'selected', optionId } });
    } else {
      entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.emitChange('permission_resolved');
    return true;
  }

  async disconnect() {
    this.cleanupRuntime(null);
    return this.snapshot();
  }

  cleanupRuntime(errorMessage) {
    for (const perm of this.pendingPermissions.values()) {
      perm.resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.pendingPermissions.clear();

    if (this.connection) {
      try { this.connection.close(); } catch {}
      this.connection = null;
    }
    if (this.child) {
      try { this.child.kill(); } catch {}
      this.child = null;
    }

    this.sessionId = null;
    this.sessionTitle = '新对话';
    this.configOptions = [];
    this.activeAssistantMsgId = null;
    this.status = errorMessage ? 'error' : 'disconnected';
    this.error = errorMessage;
    this.emitChange('disconnected');
  }
}
