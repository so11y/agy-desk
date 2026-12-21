import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DesktopApp, type DesktopSnapshot } from '../src/desktop/DesktopApp';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), copy: vi.fn(), open: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: async () => null }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.open }));
vi.mock('../src/shared/clipboard', () => ({ copyTextReliable: mocks.copy }));

function snapshot(revision: number): DesktopSnapshot {
  return {
    instanceId: 'desk', revision, agyPath: 'agy.exe', devtunnelAvailable: true,
    clients: { remote: 0 },
    agy: { status: 'connected', cwd: 'cwd' + revision, account: null, tier: null, error: null, pendingPermissions: [] },
    tunnel: { mode: 'lan', status: 'idle', pairingUrl: 'url' + revision, publicUrl: null, port: 3188, error: null },
  };
}

async function start() {
  const qr: ((src: string) => void)[] = [];
  let publish!: (event: { payload: DesktopSnapshot }) => void;
  let submit!: (next: DesktopSnapshot) => void;
  mocks.listen.mockImplementation(async (_, fn) => { publish = fn; return () => {}; });
  mocks.invoke.mockImplementation((cmd: string) => {
    if (cmd === 'get_desktop_snapshot') return Promise.resolve(snapshot(2));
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

it('ignores obsolete snapshots and late QR responses and hides the previous code immediately', async () => {
  const { qr, send } = await start();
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

it('toggles Antigravity connection, confirms QR rotation and switches to public tunnel', async () => {
  const { finish } = await start();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '断开' }));
  expect(mocks.invoke).toHaveBeenCalledWith('disconnect_agy', undefined);
  const disconnected = snapshot(3);
  disconnected.agy.status = 'disconnected';
  await finish(disconnected);
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
  expect(mocks.invoke).toHaveBeenCalledWith('connect_agy', undefined);
  await finish(snapshot(4));
  fireEvent.click(screen.getByRole('button', { name: '刷新配对码并踢出已连接设备' }));
  fireEvent.click(screen.getByRole('button', { name: '确认刷新' }));
  expect(mocks.invoke).toHaveBeenCalledWith('rotate_pairing', undefined);
  await finish(snapshot(5));
  fireEvent.click(screen.getByRole('button', { name: '公网' }));
  expect(screen.getByRole('button', { name: '微软登录' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'GitHub 登录' })).toBeInTheDocument();
});

it('reports failed device code copy independently from opening the login page', async () => {
  const { send } = await start();
  mocks.copy.mockRejectedValueOnce(new Error('denied'));
  mocks.open.mockResolvedValueOnce(undefined);
  const s = snapshot(3);
  s.tunnel.devtunnelAuth = { status: 'logging_in', provider: 'GitHub', loggedIn: false,
    error: null, userCode: '1234', verificationUrl: 'https://example.org/device' };
  send(s);
  expect(await screen.findByText('已打开 GitHub 登录页，请手动复制验证码')).toBeInTheDocument();
});
