import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { DesktopApp } from '../src/desktop/DesktopApp';
import type { DesktopSnapshot } from '../src/desktop/types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  copy: vi.fn(),
  open: vi.fn(),
  check: vi.fn(),
  relaunch: vi.fn(),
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
vi.mock('@tauri-apps/plugin-updater', () => ({ check: (...args: unknown[]) => mocks.check(...args) }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: (...args: unknown[]) => mocks.relaunch(...args) }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.open }));
vi.mock('../src/shared/clipboard', () => ({ copyTextReliable: mocks.copy }));

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.copy.mockReset();
  mocks.open.mockReset();
  mocks.check.mockReset();
  mocks.check.mockResolvedValue(null);
  mocks.relaunch.mockReset();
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
      url: 'http://127.0.0.1:4410/',
      frameUrl: 'http://127.0.0.1:50000/?hostTheme=light',
      error: null,
    },
    tunnel: {
      mode: 'lan',
      status: 'idle',
      pairingUrl: 'url' + revision,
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

it('renders full-height Hub iframe, native-tooltip window controls, and opens QR panel', async () => {
  await start(true);
  const iframe = screen.getByTitle('Antigravity Hub');
  expect(iframe).toHaveAttribute('src', 'http://127.0.0.1:50000/?hostTheme=light');
  expect(screen.getByRole('button', { name: '关闭窗口' })).toHaveAttribute('title', '关闭');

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

it('ignores duplicate QR clicks for 250ms and always honors the explicit close button', async () => {
  await start();
  const toggle = screen.getByRole('button', { name: '扫码连接' });
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(toggle);
  now.mockReturnValue(1249);
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('url2')).toBeInTheDocument();

  now.mockReturnValue(1250);
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText('url2')).toBeNull();

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText('url2')).toBeNull();
});

it('guards backdrop clicks on each opening and keeps Escape available during login', async () => {
  const { send } = await start();
  const toggle = screen.getByRole('button', { name: '扫码连接' });
  const backdrop = () => document.querySelector<HTMLElement>('.fixed.inset-0[aria-hidden="true"]')!;
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  fireEvent.click(toggle);
  now.mockReturnValue(1100);
  fireEvent.click(backdrop());
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  now.mockReturnValue(1250);
  fireEvent.click(backdrop());
  expect(toggle).toHaveAttribute('aria-expanded', 'false');

  fireEvent.click(toggle);
  fireEvent.click(backdrop());
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const login = snapshot(3, false);
  login.tunnel.devtunnelAuth.status = 'logging_in';
  send(login);
  now.mockReturnValue(1600);
  fireEvent.click(backdrop());
  fireEvent.click(toggle);
  expect(screen.getByText('正在获取验证码…')).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText('正在获取验证码…')).toBeNull();
});

it('handles verified iframe header drag/maximize messages and rejects untrusted origins', async () => {
  await start(true);
  const iframe = screen.getByTitle('Antigravity Hub') as HTMLIFrameElement;

  window.dispatchEvent(
    new MessageEvent('message', {
      origin: 'https://evil.example.com',
      source: iframe.contentWindow,
      data: { type: 'agy-up-drag' },
    }),
  );
  expect(mocks.win.startDragging).not.toHaveBeenCalled();

  window.dispatchEvent(
    new MessageEvent('message', {
      origin: 'http://127.0.0.1:50000',
      source: iframe.contentWindow,
      data: { type: 'agy-up-drag' },
    }),
  );
  expect(mocks.win.startDragging).toHaveBeenCalledTimes(1);

  window.dispatchEvent(
    new MessageEvent('message', {
      origin: 'http://127.0.0.1:50000',
      source: iframe.contentWindow,
      data: { type: 'agy-up-maximize' },
    }),
  );
  expect(mocks.win.toggleMaximize).toHaveBeenCalledTimes(1);
});

it('shows startup update card at bottom-right and keeps top QR button fixed', async () => {
  const downloadAndInstall = vi.fn(async () => {});
  mocks.check.mockResolvedValueOnce({ version: '0.3.4', downloadAndInstall });
  const { send } = await start(true);

  expect(await screen.findByText('发现新版本 v0.3.4')).toBeInTheDocument();
  const s = snapshot(3, true);
  s.clients.remote = 2;
  send(s);
  expect(screen.getByRole('button', { name: '扫码连接' }).textContent).toBe('');

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '立即更新' }));
  });
  expect(screen.queryByText('发现新版本 v0.3.4')).toBeNull();
  expect(downloadAndInstall).toHaveBeenCalledTimes(1);
  expect(mocks.relaunch).toHaveBeenCalledTimes(1);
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
  runningSnap.tunnel.pairingUrl = 'https://example.devtunnels.ms/?token=tok';
  await finish(runningSnap);
  expect(screen.getByText('https://example.devtunnels.ms/?token=tok')).toBeInTheDocument();
});
