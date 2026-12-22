import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { DesktopApp } from '../src/desktop/DesktopApp';
import type { DesktopSnapshot } from '../src/desktop/types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  copy: vi.fn(),
  open: vi.fn(),
  win: {
    startDragging: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    close: vi.fn(async () => {}),
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => mocks.win }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: async () => null }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.open }));
vi.mock('../src/shared/clipboard', () => ({ copyTextReliable: mocks.copy }));

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.copy.mockReset();
  mocks.open.mockReset();
  mocks.win.startDragging.mockClear();
  mocks.win.minimize.mockClear();
  mocks.win.toggleMaximize.mockClear();
  mocks.win.isMaximized.mockClear();
  mocks.win.close.mockClear();
});

function snapshot(revision: number, loggedIn = true): DesktopSnapshot {
  return {
    instanceId: 'desk',
    revision,
    agyPath: 'agy.exe',
    devtunnelAvailable: true,
    clients: { remote: 0 },
    hub: {
      status: 'running',
      port: 4410,
      url: 'http://127.0.0.1:4410/',
      frameUrl: 'http://127.0.0.1:50000/?hostTheme=light',
      error: null,
    },
    tunnel: {
      mode: 'lan',
      status: 'idle',
      pairingUrl: 'url' + revision,
      publicUrl: null,
      port: 3188,
      error: null,
      devtunnelAuth: {
        status: loggedIn ? 'logged_in' : 'logged_out',
        loggedIn,
        provider: loggedIn ? 'GitHub' : null,
        error: null,
      },
    },
  };
}

async function start(loggedIn = true) {
  const qr: ((src: string) => void)[] = [];
  let publish!: (event: { payload: DesktopSnapshot }) => void;
  let submit!: (next: DesktopSnapshot) => void;
  mocks.listen.mockImplementation(async (_, fn) => {
    publish = fn;
    return () => {};
  });
  mocks.invoke.mockImplementation((cmd: string) => {
    if (cmd === 'get_desktop_snapshot') return Promise.resolve(snapshot(2, loggedIn));
    if (cmd === 'get_qr_data_url') return new Promise<string>(resolve => qr.push(resolve));
    return new Promise<DesktopSnapshot>(resolve => { submit = resolve; });
  });
  await act(async () => { render(<DesktopApp />); });
  return {
    qr,
    send: (payload: DesktopSnapshot) => act(() => publish({ payload })),
    finish: (next: DesktopSnapshot) => act(async () => submit(next)),
  };
}

it('renders minimal header, Hub iframe, window controls, and opens AntD QR popover', async () => {
  await start(true);
  expect(screen.getByAltText('Agy Up')).toBeInTheDocument();
  expect(screen.queryByText('Antigravity')).toBeNull();
  expect(screen.queryByText('启动中…')).toBeNull();
  const iframe = screen.getByTitle('Antigravity Hub');
  expect(iframe).toHaveAttribute('src', 'http://127.0.0.1:50000/?hostTheme=light');

  fireEvent.click(screen.getByRole('button', { name: '最小化' }));
  expect(mocks.win.minimize).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '最大化' }));
  expect(mocks.win.toggleMaximize).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
  expect(mocks.win.close).toHaveBeenCalledTimes(1);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  });
  expect(await screen.findByText('url2')).toBeInTheDocument();
});

it('keeps dragging and double-click maximize on the header out of the pairing popover', async () => {
  await start();
  fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  const publicOption = await screen.findByText('公网');
  fireEvent.mouseDown(publicOption, { button: 0, detail: 1 });
  fireEvent.mouseDown(publicOption, { button: 0, detail: 2 });
  expect(mocks.win.startDragging).not.toHaveBeenCalled();
  expect(mocks.win.toggleMaximize).not.toHaveBeenCalled();

  fireEvent.mouseDown(screen.getByAltText('Agy Up'), { button: 0, detail: 1 });
  expect(mocks.win.startDragging).toHaveBeenCalledTimes(1);
});

it('shows chooser when not logged in and reveals QR after choosing LAN', async () => {
  const { qr } = await start(false);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  });
  expect(await screen.findByText('局域网扫码')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '微软登录' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'GitHub 登录' })).toBeInTheDocument();
  expect(qr).toHaveLength(0);

  await act(async () => {
    fireEvent.click(screen.getByText('局域网扫码'));
  });
  expect(qr).toHaveLength(1);
  expect(screen.getByText('url2')).toBeInTheDocument();
});

it('ignores obsolete snapshots and late QR responses and hides the previous code immediately', async () => {
  const { qr, send } = await start(true);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  });
  send(snapshot(1, true));
  expect(await screen.findByText('url2')).toBeInTheDocument();
  expect(qr).toHaveLength(1);
  send(snapshot(3, true));
  await act(async () => qr[1]('new'));
  await act(async () => qr[0]('old'));
  expect(screen.getByAltText('配对二维码')).toHaveAttribute('src', 'new');
  send(snapshot(4, true));
  expect(screen.queryByAltText('配对二维码')).toBeNull();
});

it('confirms QR rotation via Popconfirm and reports failed device code copy independently', async () => {
  const { send, finish } = await start(true);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  });
  await act(async () => {
    fireEvent.click(await screen.findByRole('button', { name: '刷新配对码并踢出已连接设备' }));
  });
  await act(async () => {
    fireEvent.click(await screen.findByRole('button', { name: '确认刷新' }));
  });
  expect(mocks.invoke).toHaveBeenCalledWith('rotate_pairing', undefined);
  await finish(snapshot(3, true));

  mocks.copy.mockRejectedValueOnce(new Error('denied'));
  mocks.open.mockResolvedValueOnce(undefined);
  const s = snapshot(4, false);
  s.tunnel.devtunnelAuth = {
    status: 'logging_in',
    provider: 'GitHub',
    loggedIn: false,
    error: null,
    userCode: '1234',
    verificationUrl: 'https://example.org/device',
  };
  send(s);
  expect(await screen.findByText('已打开 GitHub 登录页，请手动复制验证码')).toBeInTheDocument();
});

it('switches to public tunnel immediately even while auth is checking', async () => {
  const { send, finish } = await start(true);
  const checkingSnap = snapshot(3, false);
  checkingSnap.tunnel.devtunnelAuth = {
    status: 'checking',
    loggedIn: false,
    provider: null,
    error: null,
  };
  send(checkingSnap);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  });
  await act(async () => {
    fireEvent.click(await screen.findByText('公网'));
  });
  expect(mocks.invoke).toHaveBeenCalledWith('start_devtunnel', { provider: 'microsoft' });
  expect(screen.getByText('正在建立公网隧道…')).toBeInTheDocument();
  const runningSnap = snapshot(4, true);
  runningSnap.tunnel.mode = 'devtunnel';
  runningSnap.tunnel.status = 'running';
  runningSnap.tunnel.publicUrl = 'https://example.devtunnels.ms';
  runningSnap.tunnel.pairingUrl = 'https://example.devtunnels.ms/?token=tok';
  await finish(runningSnap);
  expect(screen.getByText('https://example.devtunnels.ms/?token=tok')).toBeInTheDocument();
});
