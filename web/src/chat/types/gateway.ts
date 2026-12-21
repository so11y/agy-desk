import type { AgentSummary } from '../../shared/types';
export { connected } from '../../shared/types';
export type Policy = 'ask' | 'turbo';
export interface PromptCapabilities {
  image: boolean;
  audio: boolean;
  embeddedContext: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  kind: 'image' | 'audio' | 'pdf' | 'text' | 'file';
  mimeType: string;
  size: number;
}

export interface TextBlock { id: string; type: 'text'; text: string }
interface TimedBlock { id: string; startedAt?: number; finishedAt?: number }
export interface ThoughtBlock extends TimedBlock { type: 'thought'; text: string }
export interface ToolBlock extends TimedBlock {
  type: 'tool';
  kind: string;
  status: string;
  title?: string;
  name?: string;
  locations?: string[];
  inputPreview?: string;
  outputPreview?: string;
}
export interface PlanBlock {
  id: string;
  type: 'plan';
  entries: { content: string; status: string }[];
}
export type Block = TextBlock | ThoughtBlock | ToolBlock | PlanBlock;
export interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  blocks: Block[];
  attachments?: Attachment[];
  streaming?: boolean;
  createdAt: number;
  stopReason?: string | null;
  error?: string;
  truncated?: boolean;
}

export interface QueueItem {
  id: string;
  text: string;
  createdAt: number;
  attachments: Attachment[];
}
export interface Session { sessionId: string; cwd: string; title: string; updatedAt: string }
export interface Project { name: string; cwd: string; active: boolean; sessions: Session[] }
export interface ConfigOption {
  id: string;
  name: string;
  currentValue: string;
  options: { value: string; name?: string }[];
}
export interface AgentState extends AgentSummary {
  sessionId: string | null;
  activeTurnId: string | null;
  sessionTitle: string;
  promptCapabilities: PromptCapabilities;
  approvalPolicy: Policy;
  defaultApprovalPolicy: Policy;
  configOptions: ConfigOption[];
  messages: Message[];
  queuedPrompts: QueueItem[];
  archivedSessions: Session[];
  projects: Project[];
}
export interface Snapshot {
  instanceId: string;
  revision: number;
  agy: AgentState;
}
