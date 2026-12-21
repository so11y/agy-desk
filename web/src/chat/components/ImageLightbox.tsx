import { useEffect, useRef, useState } from 'react';
import { Download, X } from 'lucide-react';
import { isMediaUrl } from '../lib/markdown';

export interface Preview { url: string; name?: string; alt?: string }

export function Thumbnail({ url, name, alt }: Preview) {
  if (!isMediaUrl(url)) return null;
  return <button type="button" className="md-image-btn" title={name || alt || '图片'}>
    <img className="md-image" src={url} alt={alt || name || '图片'} loading="lazy" />
  </button>;
}

export function ImageLightbox({ image, close }: { image: Preview; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const el = dialog.current!;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', escape);
    if (el.showModal) el.showModal();
    else el.setAttribute('open', '');
    return () => {
      document.removeEventListener('keydown', escape);
      el.close?.();
    };
  }, [close]);
  const { url, name, alt } = image;
  return <dialog ref={dialog} aria-label="图片预览" className="image-lightbox"
    onCancel={close} onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="image-controls">
      <span>{name || alt || '图片'}</span>
      {!failed && <a href={url + '?download=1'} download aria-label="下载原图" title="下载原图"><Download size={21} /></a>}
      <button type="button" aria-label="关闭预览" onClick={close}><X size={24} /></button>
    </div>
    {failed ? <p>图片已过期或无法加载</p> :
      <img src={url} alt={alt || name || '原图'} onError={() => setFailed(true)} />}
  </dialog>;
}
