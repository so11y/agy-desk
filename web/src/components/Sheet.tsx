import type { ReactNode } from 'react';
import { useUi } from '../stores/uiStore';

export function Sheet({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const close = () => useUi.getState().showSheet(null);
  return <div className="sheet-backdrop show" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <section id={id} className="sheet-panel" role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet-handle" />
      <header className="sheet-head">
        <h3>{title}</h3>
        <button autoFocus className="mini-action" onClick={close}>完成</button>
      </header>
      {children}
    </section>
  </div>;
}
