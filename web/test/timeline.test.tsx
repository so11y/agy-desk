import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { marked } from 'marked';
import { Timeline } from '../src/chat/components/Timeline';
import { completedMarkdown, renderMarkdown } from '../src/chat/lib/markdown';
import { useGateway } from '../src/chat/stores/gatewayStore';
import type { Message, TextBlock } from '../src/chat/types/gateway';
import { attachment, publish, snapshot } from './fixtures';

const base: Message = { id: 'm', role: 'assistant', text: '', blocks: [], createdAt: 1 };
const messages = () => useGateway.getState().snapshot!.agy.messages;

it('safely updates attachment-only messages and hides their copy button', () => {
  const user: Message = { ...base, role: 'user', attachments: [{ ...attachment, name: '<img>.png' }] };
  publish(snapshot(1, { messages: [user] }));
  const { container } = render(<Timeline />);
  expect(screen.getByText('<img>.png')).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();
  expect(screen.queryByLabelText('复制')).toBeNull();
  const before = messages()[0];
  publish(snapshot(2, { messages: [structuredClone(user)] }));
  expect(messages()[0]).toBe(before);
  publish(snapshot(3, { messages: [{ ...user, attachments: [{ ...attachment, name: 'other.pdf' }] }] }));
  expect(screen.getByText('other.pdf')).toBeInTheDocument();
  expect(screen.queryByText('<img>.png')).toBeNull();
});

it('only shows terminal statuses after completion and gives errors priority', () => {
  const msg = { ...base, stopReason: 'refusal', streaming: true };
  publish(snapshot(1, { messages: [msg] }));
  render(<Timeline />);
  expect(screen.queryByText(/拒绝/)).toBeNull();
  expect(screen.getByText('Working')).toBeInTheDocument();
  publish(snapshot(2, { messages: [{ ...msg, streaming: false }] }));
  expect(screen.getByText(/拒绝/)).toBeInTheDocument();
  publish(snapshot(3, { messages: [{ ...msg, streaming: false, error: 'failure' }] }));
  expect(screen.getByText(/failure/)).toBeInTheDocument();
  expect(screen.queryByText(/拒绝/)).toBeNull();
  publish(snapshot(4, { messages: [{ ...base, stopReason: 'end_turn' }] }));
  expect(screen.queryByText(/failure|中止/)).toBeNull();
});

it('reuses historical messages and blocks, samples streams and flushes the final token immediately', () => {
  vi.useFakeTimers();
  const parse = vi.spyOn(marked, 'parse');
  const stable: TextBlock = { id: 'a', type: 'text', text: '**stable**' };
  const update = (revision: number, text: string, streaming = true) => publish(snapshot(revision, { messages: [
    { ...base, id: 'old', text: 'history', blocks: [{ id: 'h', type: 'text', text: 'history' }] },
    { ...base, text, streaming, blocks: [{ ...stable }, { type: 'text', id: 'b', text }] },
  ] }));
  update(1, 'initial');
  const [before, active] = messages();
  render(<Timeline />);
  expect(parse).toHaveBeenCalledTimes(3);
  completedMarkdown(active.blocks[0] as TextBlock);
  expect(parse).toHaveBeenCalledTimes(3);
  update(2, 'second');
  update(3, 'third');
  expect(messages()[0]).toBe(before);
  expect(messages()[1].blocks[0]).toBe(active.blocks[0]);
  expect(parse).toHaveBeenCalledTimes(3);
  act(() => { vi.advanceTimersByTime(100); });
  expect(screen.getByText('third')).toBeInTheDocument();
  expect(parse).toHaveBeenCalledTimes(4);
  update(4, 'final', false);
  expect(screen.getByText('final')).toBeInTheDocument();
  expect(parse).toHaveBeenCalledTimes(5);
  update(3, 'ignored');
  expect(screen.queryByText('ignored')).toBeNull();
});

it('preserves collapsed plans and only follows new content within 95px of the bottom', () => {
  const update = (revision: number) => publish(snapshot(revision, { messages: [{ ...base, blocks: [
    { id: 'plan', type: 'plan', entries: [{ content: 'first', status: revision > 1 ? 'completed' : 'in_progress' }] },
    { id: 'text', type: 'text', text: 'step ' + revision },
  ] }] }));
  update(1);
  render(<Timeline />);
  const list = screen.getByLabelText('对话消息');
  Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 500 } });
  const plan = list.querySelector('details')!;
  fireEvent.click(plan.querySelector('summary')!);
  expect(plan.open).toBe(false);
  list.scrollTop = 405;
  fireEvent.scroll(list);
  update(2);
  expect(list.scrollTop).toBe(405);
  expect(plan.open).toBe(false);
  expect(list.querySelector('progress')?.value).toBe(1);
  list.scrollTop = 406;
  fireEvent.scroll(list);
  update(3);
  expect(list.scrollTop).toBe(1000);
});

it('shows jump-to-bottom button when scrolled up and pauses follow on upward wheel', () => {
  const update = (revision: number) => publish(snapshot(revision, { messages: [{ ...base, blocks: [
    { id: 'text', type: 'text', text: 'line ' + revision },
  ] }] }));
  update(1);
  render(<Timeline />);
  const list = screen.getByLabelText('对话消息');
  Object.defineProperties(list, { scrollHeight: { value: 1200 }, clientHeight: { value: 500 } });
  list.scrollTop = 700;
  fireEvent.scroll(list);
  expect(screen.queryByLabelText('回到底部')).toBeNull();
  fireEvent.wheel(list, { deltaY: -40 });
  list.scrollTop = 450;
  fireEvent.scroll(list);
  const jump = screen.getByLabelText('回到底部');
  expect(jump).toBeInTheDocument();
  update(2);
  expect(list.scrollTop).toBe(450);
  fireEvent.click(jump);
  expect(screen.queryByLabelText('回到底部')).toBeNull();
  update(3);
  expect(list.scrollTop).toBe(1200);
});

it('sanitizes markdown, renders safe links and retains copyable highlighted code', () => {
  const html = renderMarkdown([
    'file:///C:/folder/report.txt [doc](file:///C:/a.pdf) [web](https://example.org)',
    '<script>alert(1)</script>', '', '![hidden](https://example.org/a.png)', '',
    '```js', 'const v = 42;', '```',
  ].join('\n'));
  const dom = new DOMParser().parseFromString(html, 'text/html');
  expect(dom.querySelectorAll('.md-file-ref')).toHaveLength(2);
  expect(dom.querySelector('a')?.rel).toBe('noopener noreferrer');
  expect(dom.querySelector('script, img, style, [style]')).toBeNull();
  expect(dom.querySelector('.md-code-copy')).toBeTruthy();
  expect(dom.querySelector('pre code')?.textContent).toBe('const v = 42;');
  expect(dom.querySelector('.hljs-keyword')).toBeTruthy();
});

it('ends unfinished tool animations only when the reply ends', () => {
  const tool = { id: 't', type: 'tool' as const, kind: 'execute', status: 'in_progress', title: 'build' };
  const msg = { ...base, streaming: true, blocks: [tool, { id: 'b', type: 'text' as const, text: 'ok' }] };
  publish(snapshot(1, { messages: [msg] }));
  render(<Timeline />);
  expect(screen.getByText('正在执行 build')).toHaveClass('shimmer-text');
  publish(snapshot(2, { messages: [{ ...msg, streaming: false, stopReason: 'cancelled' }] }));
  expect(screen.getByText('已中断 · build')).not.toHaveClass('shimmer-text');
  expect(screen.queryByText(/正在执行/)).toBeNull();
});

it('only emits mapped same-origin image sources, while preserving file references', () => {
  const file = 'file:///C:/a%20b.png';
  const media = { [file]: { url: '/api/media/a-1', name: 'a b.png' } };
  const text = '![图](' + file + ') [文档](' + file + ') ' + file + '.';
  const dom = new DOMParser().parseFromString(renderMarkdown(text, media), 'text/html');
  expect(dom.querySelectorAll('.md-image-btn img[src="/api/media/a-1"][loading="lazy"]')).toHaveLength(3);
  expect(dom.querySelectorAll('.md-file-ref')).toHaveLength(2);
  for (const url of ['https://example.com/x', '//example.com/x', 'data:image/svg+xml,x',
    'javascript:alert(1)', '/api/media/../x', '/api/media/a?b', '/api/media/a" onerror="x']) {
    const html = renderMarkdown(text + '\n\n<img src="' + url + '">', { [file]: { url } });
    expect(html).not.toContain('<img');
    expect(html).toContain('图');
  }
  expect(renderMarkdown('![alt](https://example.com/a.png)')).not.toContain('<img');
  expect(renderMarkdown('![alt](<C:/a b.png>)', { 'C:/a b.png': media[file] })).toContain('/api/media/a-1');
});

it('opens user, agent, markdown and tool thumbnails and saves or closes the original', () => {
  const file = 'file:///C:/map.png';
  publish(snapshot(1, { messages: [
    { ...base, id: 'u', role: 'user', attachments: [
      { ...attachment, kind: 'image', name: 'user.png', previewUrl: '/api/media/u' }, { ...attachment, id: 'f', name: 'notes.txt' },
    ] },
    { ...base, blocks: [
      { id: 'a', type: 'image', url: '/api/media/a', name: 'agent.png' },
      { id: 'x', type: 'image', url: 'https://example.org/a.png' },
      { id: 'm', type: 'text', text: '![map](' + file + ')', media: { [file]: { url: '/api/media/m', name: 'map.png' } } },
      { id: 't', type: 'tool', kind: 'read', status: 'completed', images: [{ id: 't1', url: '/api/media/t', name: 'tool.png' }] },
    ] },
  ] }));
  const { container } = render(<Timeline />);
  expect(screen.getByText('notes.txt')).toBeInTheDocument();
  expect(container.querySelectorAll('.md-image')).toHaveLength(4);
  fireEvent.click(container.querySelector('summary')!);
  for (const [alt, id] of [['user.png', 'u'], ['agent.png', 'a'], ['map', 'm'], ['tool.png', 't']]) {
    fireEvent.click(screen.getByAltText(alt));
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('img')).toHaveAttribute('src', '/api/media/' + id);
    const download = screen.getByLabelText('下载原图');
    expect(download).toHaveAttribute('download');
    expect(download).toHaveAttribute('href', '/api/media/' + id + '?download=1');
    if (id === 'u') fireEvent.keyDown(document, { key: 'Escape' });
    else if (id === 'a') fireEvent.click(dialog);
    else fireEvent.click(screen.getByLabelText('关闭预览'));
    expect(screen.queryByRole('dialog')).toBeNull();
  }
  fireEvent.click(screen.getByAltText('agent.png'));
  act(() => useGateway.getState().requirePairing());
  expect(screen.queryByRole('dialog')).toBeNull();
});
