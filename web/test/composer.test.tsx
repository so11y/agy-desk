import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Composer } from '../src/chat/components/Composer';
import { Topbar } from '../src/chat/components/Topbar';
import { useComposer } from '../src/chat/stores/composerStore';
import { useGateway } from '../src/chat/stores/gatewayStore';
import { mockTransport, photo, publish, snapshot, attachment } from './fixtures';

function composer(busy = false) {
  const transport = mockTransport();
  publish(snapshot(1, busy ? { status: 'busy', activeTurnId: 'turn' } : {}));
  render(<><Topbar /><Composer /></>);
  const input = screen.getByLabelText('消息');
  const picker = document.getElementById('filePicker')!;
  const send = screen.getByRole('button', { name: busy ? '加入排队' : '发送' });
  const pick = (...files: File[]) => fireEvent.change(picker, { target: { files } });
  const enter = () => fireEvent.keyDown(input, { key: 'Enter' });
  return { ...transport, input, picker, send, pick, enter };
}

it('waits for HTTP 201 after 100%, deduplicates Enter and queues only confirmed IDs', async () => {
  const { input, picker, uploads, pick, enter, send, requests } = composer(true);
  const open = vi.spyOn(picker, 'click');
  fireEvent.click(screen.getByRole('button', { name: '添加附件' }));
  expect(open).toHaveBeenCalledOnce();
  pick(photo);
  expect(input).toHaveFocus();
  expect(send).toBeEnabled();
  expect(uploads[0].headers).toMatchObject({
    'X-Upload-Name': encodeURIComponent(photo.name), 'X-Session-Id': 'session',
    'Content-Type': 'application/octet-stream',
  });
  uploads[0].progress(50);
  expect(screen.getByText(/50%/)).toBeInTheDocument();
  uploads[0].progress(100);
  expect(screen.queryByText(/100%/)).not.toBeInTheDocument();
  expect(screen.getByText(/处理中…/)).toBeInTheDocument();
  enter();
  enter();
  expect(send).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent('上传完成后将自动发送');
  expect(requests).toHaveLength(0);
  const other = screen.getByRole('button', { name: '审批' });
  other.focus();
  uploads[0].reply(201, 'photo');
  expect(other).toHaveFocus();
  expect(screen.getByText(/已上传/)).toBeInTheDocument();
  expect(requests).toHaveLength(1);
  expect(requests[0].path).toBe('/api/chat/prompt');
  expect(requests[0].body).toEqual({ sessionId: 'session', text: '', attachmentIds: ['photo'] });
  await requests[0].reply({ snapshot: snapshot(2, {
    queuedPrompts: [{ id: 'q', text: '', createdAt: 1, attachments: [attachment] }],
  }) }, 202);
  expect(screen.getByText('[1 个附件]')).toBeInTheDocument();
  expect(screen.getByLabelText('待发送附件')).toHaveAttribute('hidden');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:' + photo.name);
  fireEvent.click(screen.getByRole('button', { name: '取消排队' }));
  expect(requests[1]).toMatchObject({ path: '/api/chat/queue/remove', body: { id: 'q' } });
});

it('click-to-send waits for queued files in a two-slot pool and preserves draft order', () => {
  const { pick, send, uploads, requests } = composer();
  pick(photo, photo, photo);
  fireEvent.click(send);
  expect(uploads).toHaveLength(2);
  expect(screen.getByText(/等待上传/)).toBeInTheDocument();
  uploads[1].reply(201, 'b');
  expect(uploads).toHaveLength(3);
  uploads[2].reply(201, 'c');
  expect(requests).toHaveLength(0);
  uploads[0].reply(201, 'a');
  expect(requests[0].body).toMatchObject({ attachmentIds: ['a', 'b', 'c'] });
});

describe('pending send invalidation', () => {
  it.each(['edit', 'add', 'remove', 'session', 'instance', 'offline', 'pairing', 'cancel', 'failure'])('%s cancels the intent', reason => {
    const { pick, enter, input, requests, uploads } = composer();
    pick(photo);
    enter();
    expect(useComposer.getState().pendingSend).toMatchObject({ sessionId: 'session', instanceId: 'server', text: '' });
    switch (reason) {
      case 'edit': fireEvent.change(input, { target: { value: 'changed' } }); break;
      case 'add': pick(photo); break;
      case 'remove': fireEvent.click(screen.getByLabelText('移除 ' + photo.name)); break;
      case 'session': publish(snapshot(2, { sessionId: 'different' })); break;
      case 'instance': publish({ ...snapshot(1), instanceId: 'different' }); break;
      case 'offline': act(() => useGateway.getState().setOnline(false)); break;
      case 'pairing': act(() => useGateway.getState().requirePairing()); break;
      case 'failure': uploads[0].reply(0); break;
      case 'cancel': fireEvent.click(screen.getByRole('button', { name: '取消自动发送' })); break;
    }
    expect(useComposer.getState().pendingSend).toBeNull();
    uploads.forEach((xhr, index) => xhr.reply(201, 'file' + index));
    expect(requests).toHaveLength(0);
    if (['session', 'instance', 'pairing', 'remove'].includes(reason)) {
      expect(uploads[0].aborted).toBe(true);
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    }
    if (reason === 'remove') expect(input).toHaveFocus();
  });
});

it('makes failed JSON responses retryable, restores desktop focus and removes ready drafts', () => {
  const { pick, input, uploads, send, requests } = composer();
  pick(photo);
  uploads[0].reply(201);
  expect(send).toBeDisabled();
  const retry = screen.getByText('重试');
  retry.focus();
  fireEvent.click(retry);
  expect(input).toHaveFocus();
  expect(uploads[1].file).toBe(photo);
  uploads[1].reply(201, 'ready');
  expect(send).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  const remove = screen.getByLabelText('移除 ' + photo.name);
  remove.focus();
  fireEvent.click(remove);
  expect(input).toHaveFocus();
  expect(requests[0]).toMatchObject({ path: '/api/attachments/remove', body: { id: 'ready' } });
});

it('cancels automatic submission on timeout and ignores a late response, even after retry', () => {
  const { uploads, pick, enter, requests, send } = composer();
  pick(photo);
  enter();
  act(() => uploads[0].ontimeout());
  publish(snapshot(2));
  expect(screen.getByRole('alert')).toHaveTextContent('上传超时');
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByText('重试'));
  uploads[0].reply(201, 'late');
  expect(requests).toHaveLength(0);
  uploads[1].reply(201, 'retry');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(send).toBeEnabled();
  expect(requests).toHaveLength(0);
  enter();
  expect(requests[0].body).toMatchObject({ attachmentIds: ['retry'] });
});

it('rechecks the aggregate media limit after the server classifies unknown files', () => {
  const { pick, uploads, enter, requests } = composer();
  pick(new File([new Uint8Array(8 * 1048576 + 1)], 'phone-photo'));
  enter();
  expect(screen.getByRole('status')).toBeInTheDocument();
  uploads[0].reply(201, 'sniffed', 'image');
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('8 MiB');
  expect(requests).toHaveLength(0);
});

it('rejects excess native media before submission and keeps the local error across snapshots', () => {
  const { pick, enter, requests, uploads } = composer();
  const big = (type: string) => new File([new Uint8Array(5 * 1048576)], 'media', { type });
  pick(big('image/jpeg'), big('audio/wav'));
  enter();
  expect(useComposer.getState().pendingSend).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('8 MiB');
  publish(snapshot(2));
  expect(screen.getByRole('alert')).toHaveTextContent('8 MiB');
  uploads[0].reply(201, 'img', 'image');
  uploads[1].reply(201, 'sound', 'audio');
  enter();
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByLabelText('关闭提示'));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  publish(snapshot(3, { promptCapabilities: { image: true, audio: false, embeddedContext: true } }));
  enter();
  expect(requests).toHaveLength(1);
});

it('preserves text and only retries expired IDs, with the original File and no extra URL', async () => {
  const { input, pick, uploads, send, requests } = composer();
  pick(photo, new File(['txt'], 'keep.txt'));
  uploads[0].reply(201, 'expired');
  uploads[1].reply(201, 'valid');
  fireEvent.change(input, { target: { value: 'keep this' } });
  fireEvent.click(send);
  await requests[0].reply({ code: 'ATTACHMENT_EXPIRED', expiredIds: ['expired'], error: '过期错误' }, 409);
  publish(snapshot(2));
  expect(screen.getByRole('alert')).toHaveTextContent('过期错误');
  expect(screen.getByText('已过期 · 点击重试')).toBeInTheDocument();
  expect(screen.getAllByText('重试')).toHaveLength(1);
  expect(useComposer.getState().drafts.map(d => d.attachment?.id)).toEqual([undefined, 'valid']);
  expect(send).toBeDisabled();
  expect(input).toHaveValue('keep this');
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('重试'));
  expect(uploads).toHaveLength(3);
  expect(uploads[2].file).toBe(photo);
  uploads[2].reply(201, 'fresh');
  expect(send).toBeEnabled();
  fireEvent.click(send);
  expect(requests[1].body).toMatchObject({ attachmentIds: ['fresh', 'valid'] });
  await requests[1].reply({ ok: true });
  expect(input).toHaveValue('');
  expect(useComposer.getState().drafts).toHaveLength(0);
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('offers retry on every submitted draft when expiredIds is empty', async () => {
  const { pick, uploads, send, requests } = composer();
  pick(photo, photo);
  uploads[0].reply(201, 'a');
  uploads[1].reply(201, 'b');
  fireEvent.click(send);
  await requests[0].reply({ code: 'ATTACHMENT_EXPIRED', expiredIds: [] }, 409);
  expect(screen.getAllByText('重试')).toHaveLength(2);
  expect(useComposer.getState().drafts.every(d => !d.attachment)).toBe(true);
  expect(send).toBeDisabled();
});

it('keeps native mixed text insertion and does not consume disabled paste', () => {
  const { input, uploads } = composer();
  const paste = (files: File[], text = '') => fireEvent.paste(input, {
    clipboardData: { files, getData: (type: string) => type === 'text/plain' ? text : '' },
  });
  expect(paste([], 'plain')).toBe(true);
  expect(paste([photo], 'caption')).toBe(true);
  expect(uploads[0].file).toBe(photo);
  expect(paste([photo])).toBe(false);
  act(() => useGateway.getState().setOnline(false));
  expect(paste([photo], 'caption')).toBe(true);
  expect(paste([photo])).toBe(true);
  expect(uploads).toHaveLength(2);
});

it('restores focus after dropping and aborts peers on upload 401', () => {
  const { input, uploads } = composer();
  const dataTransfer = { types: ['Files'], files: [photo, photo, photo] };
  fireEvent.dragEnter(document, { dataTransfer });
  expect(screen.getByText('松开以添加附件')).not.toHaveAttribute('hidden');
  fireEvent.drop(document, { dataTransfer });
  expect(screen.getByText('松开以添加附件')).toHaveAttribute('hidden');
  expect(input).toHaveFocus();
  expect(uploads).toHaveLength(2);
  uploads[0].reply(201, 'ok');
  expect(uploads).toHaveLength(3);
  publish(snapshot(2, { sessionId: 'new' }));
  expect(uploads[1].aborted && uploads[2].aborted).toBe(true);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
  fireEvent.drop(document, { dataTransfer });
  uploads[3].reply(401);
  expect(useGateway.getState().authRequired).toBe(true);
  expect(uploads[4].aborted).toBe(true);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(6);
});

it('preserves Shift+Enter and IME selection, handles a soft keyboard line break', () => {
  const { input, requests } = composer();
  fireEvent.change(input, { target: { value: '中文' } });
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  fireEvent.keyUp(input, { key: 'Enter' });
  expect(requests).toHaveLength(0);
  fireEvent(input, new InputEvent('beforeinput', { inputType: 'insertLineBreak', cancelable: true }));
  expect(requests).toHaveLength(1);
  expect(requests[0].body).toEqual({ text: '中文', sessionId: 'session' });
});

it('stopping a turn cancels pending auto-send but keeps the uploaded draft', async () => {
  const { pick, input, enter, requests, uploads } = composer(true);
  fireEvent.change(input, { target: { value: 'later' } });
  pick(photo);
  enter();
  fireEvent.click(screen.getByLabelText('停止当前回复'));
  expect(useComposer.getState().pendingSend).toBeNull();
  await requests[0].reply({ snapshot: snapshot(2) });
  uploads[0].reply(201, 'file');
  expect(requests).toHaveLength(1);
  expect(input).toHaveValue('later');
  expect(useComposer.getState().drafts[0].state).toBe('ready');
});

it('a late submission cannot unlock a newer submission even after switching back', async () => {
  const { input, enter, requests } = composer();
  fireEvent.change(input, { target: { value: 'same text' } });
  enter();
  publish(snapshot(2, { sessionId: 'another' }));
  expect(useComposer.getState().submitting).toBeNull();
  publish(snapshot(3));
  enter();
  expect(requests).toHaveLength(2);
  const second = useComposer.getState().submitting;
  await requests[0].reply({ ok: true });
  expect(useComposer.getState().submitting).toBe(second);
  expect(input).toHaveValue('same text');
  await requests[1].reply({ ok: true });
  expect(useComposer.getState().submitting).toBeNull();
  expect(input).toHaveValue('');
});

it('allows up to 20 attachments per message and rejects the 21st', () => {
  const { pick } = composer();
  const batch = Array.from({ length: 21 }, (_, i) => new File(['x'], `file-${i}.txt`, { type: 'text/plain' }));
  pick(...batch);
  expect(useComposer.getState().drafts).toHaveLength(20);
  expect(screen.getByRole('alert')).toHaveTextContent('每条消息最多 20 个附件');
});
