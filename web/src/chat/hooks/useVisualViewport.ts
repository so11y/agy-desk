import { useLayoutEffect } from 'react';

export function useVisualViewport() {
  useLayoutEffect(() => {
    const messages = document.getElementById('messages')!;
    const input = document.getElementById('promptInput')!;
    const events = new AbortController();
    const options = { signal: events.signal };
    let focusTimer: number | undefined;
    let blurTimer: number | undefined;
    let frame = 0;
    let baselineHeight = window.innerHeight;
    let viewportWidth = window.innerWidth;
    function syncViewport() {
      const vv = window.visualViewport;
      const h = vv ? Math.round(vv.height) : window.innerHeight;
      const top = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
      const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 95;
      const editable = document.activeElement?.matches('textarea, input, [contenteditable="true"]');
      if (viewportWidth !== window.innerWidth) {
        viewportWidth = window.innerWidth;
        baselineHeight = Math.max(window.innerHeight, h);
      } else if (!editable && top === 0) {
        baselineHeight = h;
      } else {
        baselineHeight = Math.max(baselineHeight, h);
      }
      document.documentElement.style.setProperty('--visible-height', h + 'px');
      document.documentElement.style.setProperty('--visible-top', top + 'px');
      const kbOpen = Boolean(editable && baselineHeight - h > 120);
      const wasOpen = document.body.classList.contains('kb-open');
      document.body.classList.toggle('kb-open', kbOpen);
      if (kbOpen && !wasOpen && atBottom) {
        frame = requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; });
      }
      if (!kbOpen && top === 0 && window.scrollY !== 0) window.scrollTo(0, 0);
    }

    window.addEventListener('orientationchange', () => {
      viewportWidth = 0;
      frame = requestAnimationFrame(syncViewport);
    }, options);
    document.addEventListener('focusin', syncViewport, options);
    document.addEventListener('focusout', () => {
      clearTimeout(focusTimer);
      focusTimer = window.setTimeout(syncViewport, 80);
    }, options);
    window.visualViewport?.addEventListener('resize', syncViewport, options);
    window.visualViewport?.addEventListener('scroll', syncViewport, options);
    window.addEventListener('resize', syncViewport, options);
    window.addEventListener('pageshow', syncViewport, options);
    document.addEventListener('visibilitychange', syncViewport, options);
    input.addEventListener('blur', () => {
      clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        window.scrollTo(0, 0);
        syncViewport();
      }, 60);
    }, options);
    syncViewport();
    return () => {
      events.abort();
      clearTimeout(focusTimer);
      clearTimeout(blurTimer);
      cancelAnimationFrame(frame);
    };
  }, []);
}
