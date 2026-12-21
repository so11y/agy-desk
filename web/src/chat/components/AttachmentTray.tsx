import { useEffect } from 'react';
import { FileText, Paperclip, X } from 'lucide-react';
import { hasFailed, useComposer, type Draft } from '../stores/composerStore';
import { useUi } from '../stores/uiStore';

function restoreFocus() {
  if (window.innerWidth > 768) document.getElementById('promptInput')?.focus({ preventScroll: true });
}

function addFiles(files: FileList | null) {
  if (!files?.length) return;
  useComposer.getState().addFiles(Array.from(files));
  restoreFocus();
}

function status(draft: Draft) {
  switch (draft.state) {
    case 'waiting': return '等待上传';
    case 'uploading': return draft.progress + '%';
    case 'processing': return '处理中…';
    case 'ready': return '已上传';
    case 'expired': return '已过期 · 点击重试';
    case 'failed': return draft.error || '上传失败';
  }
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  return bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB';
}

export function AttachmentTray() {
  const drafts = useComposer(s => s.drafts);
  const submitting = useComposer(s => !!s.submitting);
  return <div id="attachmentTray" className="attachment-tray" aria-label="待发送附件" hidden={!drafts.length}>
    {drafts.map(d => <div className="attachment-chip" key={d.key}>
      {d.preview ? <img src={d.preview} alt="" /> : <FileText size={24} />}
      <div>
        <div title={d.file.name}>{d.file.name}</div>
        <div className={'attachment-status' + (hasFailed(d) ? ' failed' : '')} title={status(d)}>
          {!hasFailed(d) && size(d.file.size) + ' · '}{status(d)}
        </div>
      </div>
      {hasFailed(d) && <button onClick={() => {
        useComposer.getState().retry(d.key);
        restoreFocus();
      }}>重试</button>}
      <button disabled={submitting} aria-label={'移除 ' + d.file.name} onClick={() => {
        useComposer.getState().remove(d.key);
        restoreFocus();
      }}><X size={15} /></button>
    </div>)}
  </div>;
}

const pickers = [
  { id: 'cameraPicker', label: '拍照', accept: 'image/*', camera: true },
  { id: 'photoPicker', label: '从相册选择', accept: 'image/*', camera: false },
  { id: 'filePicker', label: '选择文件', accept: undefined, camera: false },
];

export function AttachButton({ disabled }: { disabled: boolean }) {
  const open = useUi(s => s.popover === 'attach');
  return <>
    {pickers.map(({ id, accept, camera }) => <input key={id} id={id} type="file" hidden
      accept={accept} capture={camera ? 'environment' : undefined} multiple={!camera}
      onChange={e => {
        addFiles(e.currentTarget.files);
        e.currentTarget.value = '';
      }} />)}
    <div className="attach-menu" id="attachMenu" data-popover hidden={!open}>
      {pickers.map(({ id, label }) => <button key={id} disabled={disabled} onClick={() => {
        useUi.getState().togglePopover(null);
        document.getElementById(id)?.click();
      }}>{label}</button>)}
    </div>
    <button id="attachBtn" className="icon-btn attach-btn" data-popover title="添加附件"
      aria-label="添加附件" aria-controls="attachMenu" aria-expanded={open}
      disabled={disabled} onClick={() => {
        if (window.innerWidth <= 768 || window.matchMedia?.('(pointer: coarse)').matches) {
          document.getElementById('promptInput')?.blur();
          useUi.getState().togglePopover('attach');
        } else document.getElementById('filePicker')?.click();
      }}><Paperclip size={17} /></button>
  </>;
}

export function DropOverlay({ disabled }: { disabled: boolean }) {
  const visible = useUi(s => s.dragging);
  useEffect(() => {
    const events = new AbortController();
    const options = { signal: events.signal };
    const { setDragging } = useUi.getState();
    let depth = 0;
    const hide = () => { depth = 0; setDragging(false); };
    const files = (e: DragEvent) => e.dataTransfer?.types.includes('Files');
    document.addEventListener('dragenter', e => {
      if (!files(e)) return;
      e.preventDefault();
      depth++;
      if (!disabled) setDragging(true);
    }, options);
    document.addEventListener('dragover', e => { if (files(e)) e.preventDefault(); }, options);
    document.addEventListener('dragleave', () => { if (--depth <= 0) hide(); }, options);
    document.addEventListener('drop', e => {
      hide();
      if (!files(e)) return;
      e.preventDefault();
      if (!disabled && e.dataTransfer) addFiles(e.dataTransfer.files);
    }, options);
    window.addEventListener('blur', hide, options);
    return () => { events.abort(); hide(); };
  }, [disabled]);
  return <div className="drop-overlay" id="dropOverlay" hidden={!visible}>松开以添加附件</div>;
}
