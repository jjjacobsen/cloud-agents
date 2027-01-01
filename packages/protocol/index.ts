import type { ViewerRequest, ViewerResponse } from './viewer.ts';
import type { ImageModel, Picture, ImageRef, EnvironmentRequest, EnvironmentResult } from './media.ts';

import type { AutomationNotification, RunOptions, RunStats } from './runs.ts';
import type { UsageRequest, UsageResult } from './usage.ts';
import type { McpRequest, McpResult } from './mcp.ts';
import type { SkillRequest, SkillResult } from './skills.ts';
import type { AdminToolRequest, AdminToolResult } from './admin-tools.ts';

export type HistoryPage = { messages: View['messages']; firstEntry?: number; hasEarlier: boolean };

export type ThreadSpec = { automation: string; name: string };
export type AutomationThread = ThreadSpec & { id: string; started: number; status: RunStats['status'] };
export type View = {
  thread?: AutomationThread;
  finishedRunId?: string | null;
  threadUpdates?: { thread: AutomationThread; run?: RunStats }[];
  run?: RunStats;
  firstEntry?: number;
  hasEarlier?: boolean;
  status: 'idle' | 'running' | 'finished' | 'error';
  messages: { id: string; entryId?: number; run?: RunStats; role: 'user' | 'assistant' | 'tool'; text: string; thread?: AutomationThread; author?: string; images?: ImageRef[]; activity?: WorkerActivity; groupable?: boolean; toolGroup?: { count: number; failed: number; lastEntry: number }; bash?: { command: string; label: string }; truncated?: boolean }[];
  queue: string[];
  queueIds?: (string | null)[];
  compacting?: boolean;
  modelRequired?: boolean;
  context?: { usedTokens: number; contextWindow: number; provider: string; modelId: string; thinking: string };
  gitStatus?: string;
};

export type WorkerActivity = {
  task: string;
  label?: string;
  startedAt?: number;
  endedAt?: number;
  status: string;
  detail: string;
  tools?: string;
  model?: { provider: string; modelId: string; thinking: string };
};
export type ModelChoice = { provider?: string; modelId: string; thinking: string };
export type ClassifierChoice = { provider: string; modelId: string };
export type ModelCatalog = {
  local?: { baseUrl: string; hasKey: boolean; modelId?: string; contextWindow?: number };
  imageModels?: ImageModel[];
  classifierModels?: ClassifierChoice[];
  provider: string;
  defaultModel: string;
  models: { provider: string; id: string; levels: string[]; contextWindow: number }[];
  providers: { id: string; name: string; apiKey: boolean; oauth: boolean; connected: boolean }[];
};
export type ProviderRequest = { provider: string; method: 'api_key' | 'oauth'; key?: string };
export const localProviderId = 'local-openai';
export type LocalProviderRequest =
  | { method: 'local-save'; baseUrl: string; modelId?: string; key?: string | null; contextWindow?: number }
  | { method: 'local-remove' };
export const legacyBrokerProviders: readonly string[] = ['openrouter', 'vercel-ai-gateway', 'openai-codex', 'opencode-go', 'typesafe'];
export type CredentialDisconnectRequest = { method: 'disconnect'; provider: string; confirmed: true };
export type AuthorizationRequest = ProviderRequest | LocalProviderRequest | CredentialDisconnectRequest | { method: 'refresh' };
export type ProviderPrompt =
  | { type: 'text' | 'secret' | 'manual_code'; message: string; placeholder?: string }
  | { type: 'select'; message: string; options: readonly { id: string; label: string; description?: string }[] };
export type ProviderEvent =
  | { status: 'code'; url: string; code: string }
  | { status: 'url'; url: string; instructions?: string }
  | { status: 'progress'; message: string }
  | { status: 'prompt'; promptId: string; prompt: ProviderPrompt }
  | { status: 'dismiss'; promptId: string }
  | { status: 'done'; catalog?: ModelCatalog; message?: string }
  | { status: 'error'; error: string };
type Choices = { image?: ImageModel; classifier?: ClassifierChoice; orchestrator?: ModelChoice; worker?: ModelChoice };
export type GitHubPreset = 'git' | 'development';
export type GitHubInfo = {
  slug: string; status: 'install' | 'connected' | 'error'; message?: string;
  preset: GitHubPreset; repositories: string[]; installationId?: number;
} | null;
export type GitHubRequest =
  | { action: 'github-register'; code: string; preset: GitHubPreset }
  | { action: 'github-check' | 'github-disconnect' };
export type WorkspaceRequest =
  | GitHubRequest
  | { action: 'status' }
  | { action: 'generate'; url?: string }
  | { action: 'archive'; name: string }
  | { action: 'identity'; name: string; email: string }
  | { action: 'test' | 'clone'; url: string; target?: 'primary' | 'replace' | 'additional' };
export type WorkspaceInfo = {
  github: GitHubInfo;
  repositories: { name: string; remote: string }[];
  archived?: string; generatedKey?: string;
  directory: string; name: string; email: string; publicKey: string; remote: string; occupied: boolean;
};
export type Agent = { android?: boolean; id: string; slug: string; name: string; status: View['status'] | 'offline'; finishedRunId?: string };
export type AgentGroup = { id: string; name: string; agents: string[] };
export type AgentLayout = (AgentGroup | string)[];

export type Settings = {
  system: string;
  global: string;
  agents: (Choices & { id: string; name: string; instructions: string; catalog?: ModelCatalog })[];
};
export type RunnerConfig = Choices & { name: string; instructions: string };
export const guestBackupSocket = '/home/cloud-runner/.local/state/cloud-agents/backup.sock';
export const handoffLimit = 5;
// Steps count individual messages: even for requests, odd for replies, 2 × limit for the final receipt.
export type Handoff = { name: string; step: number };
export type RunAction = 'finish' | 'stop' | 'cancel';
export type TerminalRequest =
  | { type: 'terminalOpen'; id: string }
  | { type: 'terminalInput'; id: string; data: string }
  | { type: 'terminalClose'; id: string };
export type TerminalResponse =
  | { type: 'terminalReady'; id: string }
  | { type: 'terminalOutput'; id: string; data: string }
  | { type: 'terminalExit'; id: string; error?: string };
export type TerminalEvent =
  | { type: 'ready' }
  | { type: 'output'; data: string }
  | { type: 'exit'; error?: string };
export type FeedbackRequest = { type: 'feedback'; kind: 'browser' | 'device' | 'terminal'; text: string; history: string[]; previousNote?: string };
export type FeedbackResult = { command?: string; incomplete?: boolean; unclear?: boolean; note?: string; moreNotes?: string[]; continueNote?: boolean; message?: string; error?: string };
export type WebAppRequest = { name?: string; path?: string };
export type WebAppResult = { apps: string[] } | { body: string; kind: 'html' | 'json' } | { error: string };

export type RunnerMessage = (ClientMessage & { handoff?: Handoff; thread?: string; fresh?: ThreadSpec; adminGrant?: string; notification?: AutomationNotification })
  | { type: 'watchThreads'; ids: string[] }
  | { type: 'threads'; id: string; automation: string }
  | ViewerRequest
  | TerminalRequest
  | { type: 'control'; id: string; action: RunAction }
  | { type: 'handoffResult'; id: string; error?: string }
  | { type: 'adminToolResult'; id: string; result: AdminToolResult }
  | { type: 'history'; id: string; before: number; tools?: number; thread?: string }
  | (FeedbackRequest & { id: string })
  | { type: 'cancelFeedback'; id: string }
  | (UsageRequest & { id: string })
  | { type: 'mcp'; id: string; request: McpRequest }
  | { type: 'webApp'; id: string; request: WebAppRequest }
  | { type: 'skills'; id: string; request: SkillRequest }
  | { type: 'image'; id: string; imageId: string }
  | { type: 'environment'; id: string; request: EnvironmentRequest }
  | { type: 'workspace'; id: string; request: WorkspaceRequest }
  | { type: 'authorize'; id: string; request: AuthorizationRequest }
  | { type: 'authReply'; id: string; promptId: string; answer: string }
  | { type: 'cancelAuth'; id: string }
  | { type: 'configure'; config: RunnerConfig };

export type ClientMessage = { type: 'submit'; id: string; options?: RunOptions; author: string; text: string; images?: Picture[] };
export type Resources = { cpu: number | null; memory: { used: number; total: number }; disk: { used: number; total: number } };
export type ResourceMachine = { id: string; name: string; kind: 'client' | 'host' | 'agent'; host?: string; resources?: Resources };

export type ServerMessage = TerminalResponse | ViewerResponse
  | { type: 'resources'; resources: Resources }
  | { type: 'controlError'; id: string; message: string }
  | { type: 'completion'; id: string; message?: string; thread?: string }
  | { type: 'handoff'; id: string; runId: string; text: string }
  | { type: 'adminTool'; id: string; runId: string; grant: string; request: AdminToolRequest }
  | { type: 'history'; id: string; result: HistoryPage | { error: string } }
  | { type: 'feedbackProgress'; id: string; progress: string }
  | { type: 'feedback'; id: string; result: FeedbackResult }
  | { type: 'usage'; id: string; result: UsageResult | { error: string } }
  | { type: 'mcp'; id: string; result: McpResult }
  | { type: 'webApp'; id: string; result: WebAppResult }
  | { type: 'skills'; id: string; result: SkillResult }
  | { type: 'image'; id: string; picture?: Picture }
  | { type: 'environment'; id: string; result: EnvironmentResult }
  | { type: 'workspace'; id: string; result: WorkspaceInfo | { error: string } }
  | { type: 'authorization'; id: string; event: ProviderEvent }
  | { type: 'catalog'; catalog: ModelCatalog }
  | { type: 'view'; view: View; thread?: string; supportsThreads?: boolean }
  | { type: 'threadError'; thread: string; message: string }
  | { type: 'threads'; id: string; result: { threads: AutomationThread[] } | { error: string } }
  | { type: 'offline' }
  | { type: 'ack'; id: string }
  | { type: 'error'; id: string; message: string };
