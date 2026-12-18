export type View = {
  status: 'idle' | 'running' | 'finished' | 'error';
  messages: { id: string; role: 'user' | 'assistant' | 'tool'; text: string; author?: string; activity?: { task: string; label?: string; status: string; detail: string } }[];
  queue: string[];
  git?: { branch: string; changes: string[] };
};

export type ModelChoice = { modelId: string; thinking: string };
export type ModelCatalog = { provider: string; defaultModel: string; models: { id: string; levels: string[] }[] };
type Choices = { orchestrator?: ModelChoice; worker?: ModelChoice };
export type Agent = { id: string; slug: string; name: string; profile: string; coding: boolean; status: View['status'] | 'offline' };

export type Settings = {
  system: string;
  global: string;
  profiles: { id: string; name: string; instructions: string; coding: boolean }[];
  agents: (Choices & { id: string; name: string; profile: string; instructions: string; catalog?: ModelCatalog })[];
};
export type RunnerConfig = Choices & { name: string; instructions: string; coding: boolean };
export type RunnerMessage = ClientMessage | { type: 'configure'; config: RunnerConfig };

export type ClientMessage = { type: 'submit'; id: string; author: string; text: string };
export type ServerMessage =
  | { type: 'catalog'; catalog: ModelCatalog }
  | { type: 'view'; view: View }
  | { type: 'offline' }
  | { type: 'ack'; id: string }
  | { type: 'error'; id: string; message: string };
