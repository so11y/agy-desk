import { useEffect } from 'react';
import { startGateway } from './api/websocket';
import { AuthOverlay } from './components/AuthOverlay';
import { Composer } from './components/Composer';
import { ModelSheet } from './components/ModelSheet';
import { PermissionTray } from './components/PermissionTray';
import { SettingsSheet } from './components/SettingsSheet';
import { Sidebar } from './components/Sidebar';
import { Timeline } from './components/Timeline';
import { Topbar } from './components/Topbar';
import { useVisualViewport } from './hooks/useVisualViewport';
import { useGateway } from './stores/gatewayStore';
import { useUi } from './stores/uiStore';

export function App() {
  useVisualViewport();
  useEffect(startGateway, []);
  const collapsed = useUi(s => s.desktop && s.sidebarCollapsed);
  const drawer = useUi(s => s.drawerOpen);
  const sheet = useUi(s => s.sheet);
  const authRequired = useGateway(s => s.authRequired);
  useEffect(() => {
    const events = new AbortController();
    const options = { signal: events.signal };
    const ui = useUi.getState;
    ui().resize();
    window.addEventListener('resize', ui().resize, options);
    document.addEventListener('click', event => {
      if (ui().popover && !(event.target as Element).closest('[data-popover]')) ui().togglePopover(null);
    }, options);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') ui().showSheet(null);
    }, options);
    return () => events.abort();
  }, []);
  return <>
    <div id="appShell" className={collapsed ? 'sidebar-collapsed' : ''} inert={authRequired || !!sheet}>
      <div id="backdrop" className={'drawer-backdrop' + (drawer ? ' show' : '')}
        onClick={useUi.getState().closeDrawer} />
      <Sidebar />
      <main className="main" inert={drawer}>
        <Topbar />
        <Timeline />
        <PermissionTray />
        <Composer />
      </main>
    </div>
    {sheet === 'model' && <ModelSheet />}
    {sheet === 'settings' && <SettingsSheet />}
    {authRequired && <AuthOverlay />}
  </>;
}
