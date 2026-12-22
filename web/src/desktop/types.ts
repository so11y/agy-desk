interface HubState {
  status: 'stopped' | 'starting' | 'running' | 'error';
  url: string | null;
  frameUrl: string | null;
  error: string | null;
}

interface DesktopDevtunnelAuth {
  status: 'unknown' | 'checking' | 'logged_out' | 'logging_in' | 'logged_in' | 'error';
  loggedIn: boolean;
  provider: string | null;
  verificationUrl?: string | null;
  userCode?: string | null;
  error: string | null;
}

export interface DesktopSnapshot {
  instanceId: string;
  revision: number;
  agyPath: string | null;
  devtunnelAvailable: boolean;
  hub: HubState;
  tunnel: {
    mode: string;
    status: string;
    pairingUrl: string;
    error: string | null;
    devtunnelAuth: DesktopDevtunnelAuth;
  };
  clients: {
    remote: number;
  };
}

export interface PanelProps {
  snapshot: DesktopSnapshot | null;
  flash: (message: string) => void;
  call: (
    cmd: string,
    args?: Record<string, unknown>,
    notice?: string,
  ) => Promise<void>;
}
