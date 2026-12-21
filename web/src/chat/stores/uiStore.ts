import { create } from 'zustand';
import { useGateway } from './gatewayStore';

type Sheet = 'model' | 'settings';
type Popover = 'account' | 'approval' | 'attach' | 'workspace';
const storageKey = 'agyDesk.sidebarCollapsed';

export function readCollapsed() {
  try { return localStorage.getItem(storageKey) === '1'; } catch { return false; }
}

interface Ui {
  desktop: boolean;
  sidebarCollapsed: boolean;
  drawerOpen: boolean;
  sheet: Sheet | null;
  popover: Popover | null;
  dragging: boolean;
  resize(): void;
  toggleSidebar(): void;
  closeDrawer(): void;
  showSheet(sheet: Sheet | null): void;
  togglePopover(popover: Popover | null): void;
  setDragging(value: boolean): void;
}

const closed = { drawerOpen: false, sheet: null, popover: null, dragging: false };
export const useUi = create<Ui>((set, get) => ({
  ...closed,
  desktop: window.innerWidth > 768,
  sidebarCollapsed: readCollapsed(),
  resize() {
    const desktop = window.innerWidth > 768;
    if (desktop !== get().desktop) set({ desktop, drawerOpen: false });
  },
  toggleSidebar() {
    const { desktop, sidebarCollapsed, drawerOpen } = get();
    if (!desktop) return set({ drawerOpen: !drawerOpen, popover: null });
    try { localStorage.setItem(storageKey, sidebarCollapsed ? '0' : '1'); } catch { /* private browsing */ }
    set({ sidebarCollapsed: !sidebarCollapsed, popover: null });
  },
  closeDrawer: () => set({ drawerOpen: false }),
  showSheet: sheet => set({ sheet, popover: null, drawerOpen: false }),
  togglePopover: popover => set({ popover: get().popover === popover ? null : popover }),
  setDragging: dragging => set({ dragging }),
}));

export const sidebarExpanded = (s: Ui) => s.desktop ? !s.sidebarCollapsed : s.drawerOpen;

useGateway.subscribe((next, prev) => {
  if (next.authRequired || next.snapshot?.instanceId !== prev.snapshot?.instanceId ||
      next.snapshot?.agy.sessionId !== prev.snapshot?.agy.sessionId) {
    const { sheet } = useUi.getState();
    useUi.setState(next.authRequired ? closed : {
      dragging: false, popover: null, sheet: sheet === 'model' ? null : sheet,
    });
  }
});
