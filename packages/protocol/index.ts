export type View = {
  status: 'idle' | 'running' | 'finished' | 'error';
  messages: { id: string; role: 'user' | 'assistant' | 'tool'; text: string; author?: string }[];
  queue: string[];
};

export type ClientMessage = { type: 'submit'; id: string; author: string; text: string };
export type ServerMessage =
  | { type: 'view'; view: View }
  | { type: 'offline' }
  | { type: 'ack'; id: string }
  | { type: 'error'; id: string; message: string };
