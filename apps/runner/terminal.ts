import { openTerminal, type RemoteTerminal } from '@earendil-works/pi-env';
import type { ServerMessage } from '../../packages/protocol/index.ts';
import { makeGuestTools } from './tools.ts';

type Terminal = {
  remote?: RemoteTerminal;
  closing: boolean;
  close: (error?: string) => Promise<void>;
};

export function guestTerminals(send: (message: ServerMessage) => void) {
  const terminals = new Map<string, Terminal>();

  async function open(id: string) {
    if (terminals.has(id)) return;
    const { cwd, connection } = makeGuestTools();
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const output = (data: string) => {
      if (data) send({ type: 'terminalOutput', id, data });
    };
    let pending = '';
    const terminal: Terminal = {
      closing: false,
      async close(error) {
        if (terminal.closing) return;
        terminal.closing = true;
        if (terminal.remote) {
          terminal.remote.close();
          await terminal.remote.exited.catch(() => {});
        }
        await connection.close();
        terminals.delete(id);
        send({ type: 'terminalExit', id, error });
      },
    };
    terminals.set(id, terminal);

    let error: string | undefined;
    try {
      const remote = await openTerminal(connection, {
        cwd,
        // Use Readline without user bindings, disk history or history expansion.
        argv: ['/bin/bash', '--noprofile', '--norc', '+H', '-i'],
        // VT100 Readline redraws with cursor movement and erase, not insert/delete.
        env: { HISTFILE: '', HISTSIZE: '500', INPUTRC: '/dev/null', TERM: 'vt100', NO_COLOR: '1', PS1: 'agent$ ' },
        // Match the browser terminal's virtual dimensions for cursor reports.
        cols: 4000,
        rows: 24,
        onData(bytes) {
          if (terminal.closing) return;
          const data = decoder.decode(bytes, { stream: true });
          if (terminal.remote) output(data);
          else pending += data;
        },
      });
      if (terminal.closing) return;
      terminal.remote = remote;
      send({ type: 'terminalReady', id });
      output(pending);
      pending = '';
      await remote.exited;
    } catch {
      error = terminal.remote ? 'Authentication terminal disconnected' : 'Could not open authentication terminal';
    } finally {
      if (!terminal.closing) {
        output(decoder.decode());
        await terminal.close(error);
      }
    }
  }

  return {
    get active() { return terminals.size > 0; },
    open,
    input(id: string, data: string) {
      const terminal = terminals.get(id);
      if (terminal && !terminal.closing) terminal.remote?.write(data);
    },
    close(id: string) {
      return terminals.get(id)?.close();
    },
    closeAll() {
      for (const terminal of terminals.values()) void terminal.close();
    },
  };
}
