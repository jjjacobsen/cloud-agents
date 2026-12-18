export type View = {
  status: 'idle' | 'running' | 'finished' | 'error';
  messages: { id: string; role: 'user' | 'assistant' | 'tool'; text: string; author?: string; activity?: { task: string; label?: string; status: string; detail: string } }[];
  queue: string[];
  directory?: string;
  context?: { usedTokens: number; contextWindow: number; provider: string; modelId: string; thinking: string };
  git?: { branch: string; changes: string[] };
};

export type ModelChoice = { provider?: string; modelId: string; thinking: string };
export type ModelCatalog = {
  provider: string;
  defaultModel: string;
  models: { provider: string; id: string; levels: string[]; contextWindow: number }[];
  providers: { id: string; name: string; apiKey: boolean; oauth: boolean; connected: boolean }[];
};
export type ProviderRequest = { provider: string; method: 'api_key' | 'oauth'; key?: string };
export type ProviderEvent = { status: 'code' | 'done' | 'error'; url?: string; code?: string; error?: string; catalog?: ModelCatalog };
type Choices = { orchestrator?: ModelChoice; worker?: ModelChoice };
export type Agent = { id: string; slug: string; name: string; profile: string; coding: boolean; status: View['status'] | 'offline' };

export type Settings = {
  system: string;
  global: string;
  profiles: { id: string; name: string; instructions: string; coding: boolean }[];
  agents: (Choices & { id: string; name: string; profile: string; instructions: string; catalog?: ModelCatalog })[];
};
export type RunnerConfig = Choices & { name: string; instructions: string; coding: boolean };
export type RunnerMessage = ClientMessage
  | { type: 'authorize'; id: string; request: ProviderRequest }
  | { type: 'cancelAuth'; id: string }
  | { type: 'configure'; config: RunnerConfig };

export type ClientMessage = { type: 'submit'; id: string; author: string; text: string };
export type ServerMessage =
  | { type: 'authorization'; id: string; event: ProviderEvent }
  | { type: 'catalog'; catalog: ModelCatalog }
  | { type: 'view'; view: View }
  | { type: 'offline' }
  | { type: 'ack'; id: string }
  | { type: 'error'; id: string; message: string };
