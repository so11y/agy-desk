import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App } from '../src/chat/App';
import { useComposer } from '../src/chat/stores/composerStore';
import { useGateway } from '../src/chat/stores/gatewayStore';
import { readCollapsed, useUi } from '../src/chat/stores/uiStore';
import { mockTransport, photo, snapshot } from './fixtures';

async function start(initial = snapshot()) {
  const transport = mockTransport();
  const view = render(<App />);
  const request = transport.requests.shift()!;
  expect(request.path).toBe('/api/state');
  await request.reply({ snapshot: initial });
  return { ...transport, view };
}

it('persists desktop collapse across reload, independent of the mobile drawer', async () => {
  const { view } = await start();
  const menu = screen.getByRole('button', { name: '切换侧栏' });
  const sidebar = document.getElementById('sidebar')!;
  fireEvent.click(menu);
  expect(document.getElementById('appShell')).toHaveClass('sidebar-collapsed');
  expect(sidebar).toHaveAttribute('inert');
  expect(localStorage.getItem('agyDesk.sidebarCollapsed')).toBe('1');
  vi.stubGlobal('innerWidth', 768);
  fireEvent.resize(window);
  fireEvent.click(menu);
  expect(sidebar).toHaveClass('open');
  expect(document.getElementById('backdrop')).toHaveClass('show');
  expect(sidebar).not.toHaveAttribute('inert');
  view.unmount();
  vi.stubGlobal('innerWidth', 769);
  useUi.setState({ ...useUi.getInitialState(), sidebarCollapsed: readCollapsed() });
  await start();
  const restored = screen.getByRole('button', { name: '切换侧栏' });
  expect(restored).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(restored);
  expect(restored).toHaveAttribute('aria-expanded', 'true');
  expect(localStorage.getItem('agyDesk.sidebarCollapsed')).toBe('0');
});

it('touch menu opens camera, gallery and file inputs without refocusing the keyboard', async () => {
  vi.stubGlobal('innerWidth', 400);
  const { uploads, sockets } = await start();
  const input = screen.getByLabelText('消息');
  const attach = screen.getByLabelText('添加附件');
  for (const [name, id] of [['拍照', 'cameraPicker'], ['从相册选择', 'photoPicker'], ['选择文件', 'filePicker']]) {
    const picker = document.getElementById(id)!;
    const open = vi.spyOn(picker, 'click');
    input.focus();
    fireEvent.click(attach);
    expect(attach).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByText(name));
    expect(open).toHaveBeenCalledOnce();
    expect(attach).toHaveAttribute('aria-expanded', 'false');
    expect(input).not.toHaveFocus();
  }
  fireEvent.change(document.getElementById('cameraPicker')!, { target: { files: [photo] } });
  expect(input).not.toHaveFocus();
  sockets[0].revoke();
  expect(uploads[0].aborted).toBe(true);
  expect(useComposer.getState().drafts).toHaveLength(0);
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});

it('binds prompt and cancel IDs and discards delayed responses from before re-pairing', async () => {
  const { requests, sockets } = await start(snapshot(1, { status: 'busy', activeTurnId: 'turn' }));
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: 'draft' } });
  fireEvent.click(screen.getByRole('button', { name: '加入排队' }));
  fireEvent.click(screen.getByRole('button', { name: '停止当前回复' }));
  const [send, cancel] = requests.splice(0);
  expect(send).toMatchObject({ path: '/api/chat/prompt', body: { sessionId: 'session', text: 'draft' } });
  expect(cancel).toMatchObject({ path: '/api/chat/cancel', body: { turnId: 'turn' } });
  sockets[0].revoke();
  expect(send.signal.aborted && cancel.signal.aborted).toBe(true);
  expect(screen.getByRole('dialog', { name: '配对验证' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('配对码'), { target: { value: 'synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: '验证并进入' }));
  expect(requests[0]).toMatchObject({ path: '/api/auth/pair', body: { token: 'synthetic' } });
  await requests[0].reply({ ok: true });
  expect(requests[1].path).toBe('/api/state');
  await requests[1].reply({ snapshot: snapshot(2) });
  await send.reply({}, 401);
  await cancel.reply({ snapshot: snapshot(3) });
  expect(useGateway.getState().authRequired).toBe(false);
  expect(useGateway.getState().snapshot?.revision).toBe(2);
  expect(input).toHaveValue('draft');
});

it('does not let a streaming snapshot clear a local send error', async () => {
  const { requests, sockets } = await start();
  const input = screen.getByLabelText('消息');
  fireEvent.change(input, { target: { value: 'keep this' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await requests[0].reply({ error: '请稍后重试' }, 409);
  sockets[0].sendSnapshot(snapshot(2, { status: 'busy' }));
  sockets[0].sendSnapshot(snapshot(3, { error: '网关故障' }));
  expect(screen.getByRole('alert')).toHaveTextContent('请稍后重试');
  expect(input).toHaveValue('keep this');
  fireEvent.click(screen.getByLabelText('关闭提示'));
  expect(screen.getByRole('alert')).toHaveTextContent('网关故障');
});

it('persists default Turbo and connects and disconnects ACP inside settings', async () => {
  const { requests } = await start();
  fireEvent.click(document.getElementById('settingsTrigger')!);
  const sheet = within(screen.getByRole('dialog', { name: '设置' }));
  const toggle = sheet.getByRole('switch', { name: '新会话默认开启 Turbo' });
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(requests[0]).toMatchObject({ path: '/api/settings', body: { defaultApprovalPolicy: 'turbo' } });
  await requests[0].reply({ snapshot: snapshot(2, { defaultApprovalPolicy: 'turbo', approvalPolicy: 'ask' }) });
  expect(toggle).toBeChecked();
  fireEvent.click(sheet.getByText('断开连接'));
  expect(requests[1]).toMatchObject({ path: '/api/agents/agy/disconnect', body: {} });
  await requests[1].reply({ snapshot: snapshot(3, { status: 'disconnected', sessionId: null, defaultApprovalPolicy: 'turbo' }) });
  fireEvent.click(sheet.getByText('连接'));
  expect(requests[2]).toMatchObject({ path: '/api/agents/agy/connect', body: {} });
  await requests[2].reply({ snapshot: snapshot(4, { defaultApprovalPolicy: 'turbo' }) });
  expect(sheet.getByText('断开连接')).toBeEnabled();
});

it('keeps mode hidden and handles model, approval, permissions and archive actions', async () => {
  const session = { sessionId: 'old', title: '示例对话', cwd: 'E:/project', updatedAt: '' };
  const { requests } = await start(snapshot(1, {
    configOptions: [
      { id: 'mode', name: '隐藏模式', currentValue: 'm', options: [{ value: 'm' }] },
      { id: 'model', name: '模型', currentValue: 'a', options: [{ value: 'a', name: 'Neon' }, { value: 'b', name: 'Carbon' }] },
    ],
    projects: [{ cwd: session.cwd, name: 'project', active: true, sessions: [session] }],
    archivedSessions: [{ ...session, sessionId: 'archived', title: '历史对话' }],
    pendingPermissions: [{ id: 'p', title: '查看文件', options: [{ name: '允许一次', kind: 'allow_once', optionId: 'yes' }] }],
  }));
  fireEvent.click(screen.getByText('Neon'));
  expect(screen.queryByText('隐藏模式')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Carbon'));
  expect(requests[0]).toMatchObject({ path: '/api/session/config', body: { sessionId: 'session', configId: 'model', value: 'b' } });
  fireEvent.click(screen.getByText('完成'));
  fireEvent.click(screen.getByText('审批'));
  fireEvent.click(screen.getByText('Turbo（全自动）'));
  expect(requests[1]).toMatchObject({ path: '/api/session/approval-policy', body: { policy: 'turbo' } });
  fireEvent.click(screen.getByText('允许一次'));
  expect(requests[2]).toMatchObject({ path: '/api/permissions/p', body: { optionId: 'yes' } });
  fireEvent.click(screen.getByLabelText('归档会话'));
  expect(requests[3]).toMatchObject({ path: '/api/session/archive', body: { sessionId: 'old', archived: true } });
  fireEvent.click(screen.getByText('已归档 (1)'));
  fireEvent.click(screen.getByLabelText('取消归档'));
  expect(requests[4]).toMatchObject({ path: '/api/session/archive', body: { sessionId: 'archived', archived: false } });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const moreButtons = screen.getAllByLabelText('更多操作');
  fireEvent.click(moreButtons[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
  expect(requests).toHaveLength(5);
  fireEvent.click(moreButtons[1]);
  fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
  expect(requests[5]).toMatchObject({ path: '/api/session/delete', body: { sessionId: 'archived' } });
  confirm.mockRestore();
});

it('opens session menus above the history footer and down when there is room', async () => {
  const session = { sessionId: 'old', title: '示例对话', cwd: 'E:/project', updatedAt: '' };
  vi.stubGlobal('innerHeight', 800);
  await start(snapshot(1, { projects: [{ cwd: session.cwd, name: 'project', active: true, sessions: [session] }] }));
  const history = screen.getByRole('navigation', { name: '对话列表' });
  const button = within(history).getByLabelText('更多操作');
  vi.spyOn(history, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 250, 600));
  const rect = vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 590, 25, 25));
  fireEvent.click(button);
  expect(screen.getByRole('menu')).toHaveClass('up');
  fireEvent.scroll(history);
  rect.mockReturnValue(new DOMRect(0, 100, 25, 25));
  fireEvent.click(button);
  expect(screen.getByRole('menu')).not.toHaveClass('up');
});

it('keeps new chat, workspace switching and loading available after active deletion', async () => {
  const session = { sessionId: 'old', title: '之前的对话', cwd: 'E:/other', updatedAt: '' };
  const { requests } = await start(snapshot(1, {
    sessionId: null,
    projects: [{ cwd: session.cwd, name: 'other', active: false, sessions: [session] }],
  }));
  fireEvent.click(screen.getByRole('button', { name: '新对话' }));
  expect(requests[0]).toMatchObject({ path: '/api/session/new', body: { cwd: 'E:/project' } });
  await requests[0].reply({ ok: true });
  fireEvent.click(screen.getByLabelText('切换工作区'));
  fireEvent.click(screen.getByRole('menuitem', { name: /other/ }));
  expect(requests[1]).toMatchObject({ path: '/api/session/new', body: { cwd: session.cwd } });
  await requests[1].reply({ ok: true });
  fireEvent.click(screen.getByText(session.title));
  expect(requests[2]).toMatchObject({ path: '/api/session/load', body: { sessionId: 'old' } });
});

it('keeps the custom workspace input visible while the mobile keyboard is open', async () => {
  const viewport = Object.assign(new EventTarget(), { height: 850, offsetTop: 0 });
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('visualViewport', viewport);
  await start();
  fireEvent.click(screen.getByLabelText('切换工作区'));
  const input = screen.getByLabelText('添加其他目录');
  input.focus();
  viewport.height = 450;
  act(() => viewport.dispatchEvent(new Event('resize')));
  expect(document.body).toHaveClass('kb-open');
  expect(input).toHaveFocus();
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: string): string }>('node:fs');
  const css = fs.readFileSync('src/chat/styles/composer.css', 'utf8');
  const hidden = css.match(/body\.kb-open \.composer-context-bar[^{]+/)![0].trim();
  const bar = input.closest('.composer-context-bar')!;
  expect(bar.matches(hidden)).toBe(false);
  fireEvent.click(screen.getByLabelText('切换工作区'));
  expect(bar.matches(hidden)).toBe(true);
});

it('locks the mobile layout to the visual viewport when the keyboard opens', async () => {
  const viewport = Object.assign(new EventTarget(), { height: 850, offsetTop: 0 });
  vi.stubGlobal('innerHeight', 850);
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('visualViewport', viewport);
  await start();
  screen.getByLabelText('消息').focus();
  viewport.height = 450;
  viewport.offsetTop = 35;
  act(() => viewport.dispatchEvent(new Event('resize')));
  expect(document.body).toHaveClass('kb-open');
  const root = document.adoptedStyleSheets.map(s => s.cssRules[0] as CSSStyleRule)
    .find(rule => rule.selectorText === ':root')!;
  expect(root.style.getPropertyValue('--visible-height')).toBe('450px');
  expect(root.style.getPropertyValue('--visible-top')).toBe('35px');
  expect(document.querySelector('[style]')).toBeNull();
  viewport.height = 850;
  viewport.offsetTop = 0;
  act(() => viewport.dispatchEvent(new Event('resize')));
  expect(document.body).not.toHaveClass('kb-open');
});

it('accepts a new HTTP instance after a last revision from the old socket', async () => {
  const { requests, sockets } = await start();
  fireEvent.focus(window);
  sockets[0].sendSnapshot(snapshot(2));
  await requests[0].reply({ snapshot: { ...snapshot(1), instanceId: 'restart' } });
  expect(sockets[0].close).toHaveBeenCalled();
  expect(useGateway.getState().snapshot?.instanceId).toBe('restart');
  sockets[0].sendSnapshot(snapshot(3));
  expect(useGateway.getState().snapshot?.instanceId).toBe('restart');
});

it('shows only real connected tiers and dismisses model settings on session switch', async () => {
  const { sockets } = await start(snapshot(1, {
    configOptions: [{ id: 'model', name: 'Model', currentValue: 'a', options: [{ value: 'a' }] }],
  }));
  expect(screen.getByTitle('账号与订阅信息')).toHaveTextContent('账号');
  fireEvent.click(screen.getByText('a'));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  sockets[0].sendSnapshot(snapshot(2, { sessionId: 'other', tier: { name: 'Pro' } }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByTitle('账号与订阅信息')).toHaveTextContent('Pro');
  sockets[0].sendSnapshot(snapshot(3, { status: 'disconnected', sessionId: null, tier: { name: 'Pro' } }));
  expect(screen.getByTitle('账号与订阅信息')).toHaveTextContent('账号');
});

it('groups Running/Idle sessions and switches workspaces from the composer bar', async () => {
  const s1 = { sessionId: 'session', title: '正在运行任务', cwd: 'D:/code/fulate', updatedAt: '2026-12-21T06:00:00Z' };
  const s2 = { sessionId: 'idle-1', title: '空闲会话', cwd: 'D:/code/other', updatedAt: '2026-12-21T05:00:00Z' };
  const { requests, sockets } = await start(snapshot(1, {
    status: 'busy',
    activeTurnId: 'turn-1',
    cwd: 'D:/code/fulate',
    branch: 'main',
    projects: [
      { cwd: 'D:/code/fulate', name: 'fulate', active: true, pinned: true, sessions: [s1] },
      { cwd: 'D:/code/other', name: 'other', active: false, pinned: true, sessions: [s2] },
    ],
  }));
  const runningSection = screen.getByRole('region', { name: 'Running' });
  const idleSection = screen.getByRole('region', { name: 'Idle' });
  expect(within(runningSection).getByText('正在运行任务')).toBeInTheDocument();
  expect(within(idleSection).getByText('空闲会话')).toBeInTheDocument();
  expect(screen.getByText('main')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '新对话' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '切换工作区' })).toBeDisabled();

  sockets[0].sendSnapshot(snapshot(2, {
    status: 'connected',
    activeTurnId: null,
    cwd: 'D:/code/fulate',
    branch: 'main',
    projects: [
      { cwd: 'D:/code/fulate', name: 'fulate', active: true, pinned: true, sessions: [s1] },
      { cwd: 'D:/code/other', name: 'other', active: false, pinned: true, sessions: [s2] },
    ],
  }));
  expect(screen.queryByRole('region', { name: 'Running' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '新对话' }));
  expect(requests[0]).toMatchObject({ path: '/api/session/new', body: { cwd: 'D:/code/fulate' } });
  await requests[0].reply({ ok: true });

  fireEvent.click(screen.getByRole('button', { name: '切换工作区' }));
  const menu = screen.getByRole('menu', { name: '工作区列表' });
  fireEvent.click(within(menu).getByRole('menuitem', { name: /other/ }));
  expect(requests[1]).toMatchObject({ path: '/api/session/new', body: { cwd: 'D:/code/other' } });
  await requests[1].reply({ ok: true });

  fireEvent.click(screen.getByRole('button', { name: '切换工作区' }));
  fireEvent.change(screen.getByLabelText('添加其他目录'), { target: { value: 'D:/code/new-app' } });
  fireEvent.click(within(screen.getByRole('menu', { name: '工作区列表' })).getByRole('button', { name: '添加' }));
  expect(requests[2]).toMatchObject({ path: '/api/projects/add', body: { cwd: 'D:/code/new-app', switchNow: true } });

  sockets[0].sendSnapshot(snapshot(3, {
    status: 'connected',
    sessionTitle: 'Simple Greeting',
    cwd: 'D:/code/fulate',
    branch: 'main',
    projects: [{ cwd: 'D:/code/fulate', name: 'fulate', active: true, pinned: true, sessions: [s1] }],
    messages: [{ id: 'm1', role: 'user', text: 'hi', blocks: [], createdAt: 1 }],
  }));
  expect(screen.queryByRole('button', { name: '切换工作区' })).toBeNull();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('fulate/Simple Greeting');
});
