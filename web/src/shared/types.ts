export type Status = 'disconnected' | 'connecting' | 'connected' | 'busy' | 'error';

export interface Permission {
  id: string;
  title: string;
  rawInput?: string | null;
  options: { optionId: string; kind?: string; name?: string }[];
}

export interface AgentSummary {
  status: Status;
  error: string | null;
  account: { email: string; name: string } | null;
  tier: { name?: string } | null;
  cwd: string;
  pendingPermissions: Permission[];
}

export function connected(status?: Status) {
  return status === 'connected' || status === 'busy';
}
