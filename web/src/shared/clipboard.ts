export async function copyTextReliable(text: string) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* Fall back when clipboard permission is unavailable. */ }
  }
  const previous = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position: fixed; opacity: 0; pointer-events: none; left: -9999px';
  ta.readOnly = true;
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    if (!document.execCommand('copy')) throw new Error('复制失败');
  } finally {
    ta.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}
