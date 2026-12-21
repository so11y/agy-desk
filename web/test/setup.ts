import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { useGateway } from '../src/chat/stores/gatewayStore';
import { useComposer } from '../src/chat/stores/composerStore';
import { useUi } from '../src/chat/stores/uiStore';

beforeEach(() => {
  vi.stubGlobal('innerWidth', 1024);
  vi.stubGlobal('scrollTo', vi.fn());
  Object.assign(URL, {
    createObjectURL: vi.fn((file: File) => 'blob:' + file.name),
    revokeObjectURL: vi.fn(),
  });
  useUi.getState().resize();
});

afterEach(() => {
  cleanup();
  useGateway.getState().requirePairing();
  useGateway.setState(useGateway.getInitialState(), true);
  useComposer.setState(useComposer.getInitialState(), true);
  useUi.setState(useUi.getInitialState(), true);
  localStorage.clear();
  document.body.classList.remove('kb-open');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
