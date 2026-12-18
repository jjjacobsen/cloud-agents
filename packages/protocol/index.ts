export type View = {
  status: 'idle' | 'running' | 'finished' | 'error';
  messages: { id: string; role: 'user' | 'assistant' | 'tool'; text: string; author?: string; activity?: { task: string; status: string; detail: string } }[];
  queue: string[];
  git?: { branch: string; changes: string[] };
};

export type Agent = { id: string; name: string; profile: string; coding: boolean; status: View['status'] | 'offline' };

export type Settings = {
  system: string;
  global: string;
  profiles: { id: string; name: string; instructions: string; coding: boolean }[];
  agents: { id: string; name: string; profile: string; instructions: string }[];
};
export type RunnerConfig = { name: string; instructions: string; coding: boolean };
export type RunnerMessage = ClientMessage | { type: 'configure'; config: RunnerConfig };

export type ClientMessage = { type: 'submit'; id: string; author: string; text: string };
export type ServerMessage =
  | { type: 'view'; view: View }
  | { type: 'offline' }
  | { type: 'ack'; id: string }
  | { type: 'error'; id: string; message: string };
