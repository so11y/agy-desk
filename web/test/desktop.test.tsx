import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { DesktopApp } from '../src/desktop/DesktopApp';
import { PairingWindow } from '../src/desktop/PairingWindow';
import type { DesktopSnapshot } from '../src/desktop/types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  copy: vi.fn(),
  open: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: async () => null }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.open }));
vi.mock('../src/shared/clipboard', () => ({ copyTextReliable: mocks.copy }));

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.copy.mockReset();
  mocks.open.mockReset();
});

function snapshot(revision: number): DesktopSnapshot {
  return {
    instanceId: 'desk',
    revision,
    agyPath: 'agy.exe',
    devtunnelAvailable: true,
    clients: { remote: 0 },
    hub: { status: 'running', port: 4410, url: 'http://127.0.0.1:4410/', error: null },
    tunnel: {
      mode: 'lan',
      status: 'idle',
      pairingUrl: 'url' + revision,
      publicUrl: null,
      port: 3188,
      error: null,
    },
  };
}

async function startPairing() {
  const qr: ((src: string) => void)[] = [];
  let publish!: (event: { payload: DesktopSnapshot }) => void;
  let submit!: (next: DesktopSnapshot) => void;
  mocks.listen.mockImplementation(async (_, fn) => {
    publish = fn;
    return () => {};
  });
  mocks.invoke.mockImplementation((cmd: string) => {
    if (cmd === 'get_desktop_snapshot') return Promise.resolve(snapshot(2));
    if (cmd === 'get_qr_data_url') return new Promise<string>(resolve => qr.push(resolve));
    return new Promise<DesktopSnapshot>(resolve => { submit = resolve; });
  });
  await act(async () => { render(<PairingWindow />); });
  return {
    qr,
    send: (payload: DesktopSnapshot) => act(() => publish({ payload })),
    finish: (next: DesktopSnapshot) => act(async () => submit(next)),
  };
}

it('toolbar triggers reload, restart_hub, and open_pairing_window', async () => {
  mocks.listen.mockImplementation(async () => () => {});
  mocks.invoke.mockImplementation((cmd: string) => {
    if (cmd === 'get_desktop_snapshot') return Promise.resolve(snapshot(2));
    if (cmd === 'restart_hub') return Promise.resolve(snapshot(3));
    return Promise.resolve(undefined);
  });
  await act(async () => { render(<DesktopApp />); });
  expect(screen.getByText('已就绪')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(mocks.invoke).toHaveBeenCalledWith('reload_hub');

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '重启 Hub' }));
  });
  expect(mocks.invoke).toHaveBeenCalledWith('restart_hub');

  fireEvent.click(screen.getByRole('button', { name: '扫码连接' }));
  expect(mocks.invoke).toHaveBeenCalledWith('open_pairing_window');
});

it('ignores obsolete snapshots and late QR responses and hides the previous code immediately', async () => {
  const { qr, send } = await startPairing();
  send(snapshot(1));
  expect(screen.getByText('url2')).toBeInTheDocument();
  expect(qr).toHaveLength(1);
  send(snapshot(3));
  await act(async () => qr[1]('new'));
  await act(async () => qr[0]('old'));
  expect(screen.getByAltText('配对二维码')).toHaveAttribute('src', 'new');
  send(snapshot(4));
  expect(screen.queryByAltText('配对二维码')).toBeNull();
});

it('confirms QR rotation and switches to public tunnel in pairing window', async () => {
  const { finish } = await startPairing();
  fireEvent.click(screen.getByRole('button', { name: '刷新配对码并踢出已连接设备' }));
  fireEvent.click(screen.getByRole('button', { name: '确认刷新' }));
  expect(mocks.invoke).toHaveBeenCalledWith('rotate_pairing', undefined);
  await finish(snapshot(3));
  fireEvent.click(screen.getByRole('button', { name: '公网' }));
  expect(screen.getByRole('button', { name: '微软登录' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'GitHub 登录' })).toBeInTheDocument();
});

it('reports failed device code copy independently from opening the login page', async () => {
  const { send } = await startPairing();
  mocks.copy.mockRejectedValueOnce(new Error('denied'));
  mocks.open.mockResolvedValueOnce(undefined);
  const s = snapshot(3);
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
