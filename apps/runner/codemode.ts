import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  CodemodeSandbox,
  loadQuickJSWasm,
  RemoteCodemodeSandbox,
  serveCodemodeRemote,
  type CodemodeRemote,
  type CodemodeRemoteMessage,
  type CodemodeRemoteReply,
} from '@earendil-works/pi-codemode';
import { openProcess, type Connection } from '@earendil-works/pi-env';

export function makeCodemodeSandbox(connection?: Connection) {
  // Do not host the VM in the credential-owning process on guests.
  return connection ? new RemoteCodemodeSandbox({ remote: () => guestSandbox(connection) }) : new CodemodeSandbox();
}

function guestSandbox(connection: Connection): CodemodeRemote {
  return {
    async execute(request, exchange) {
      const tools = new Set(request.data.tools.map(tool => tool.name));
      const globals = new Set(request.data.globals.map(global => global.name));
      const output = new PassThrough();
      const lines = createInterface({ input: output, crlfDelay: Infinity });
      try {
        const child = await openProcess(connection, {
          argv: [process.execPath, fileURLToPath(import.meta.url)],
          cwd: '/',
          inheritEnv: false,
          onStdout: bytes => { output.write(bytes); },
        });
        try {
          const exited = child.exited.finally(() => output.end());
          child.write(`${JSON.stringify(request)}\n`);
          async function relay() {
            for await (const line of lines) {
              const { id, messages } = JSON.parse(line) as { id: number; messages: CodemodeRemoteMessage[] };
              // The guest can call only the tools and globals declared for this run.
              if (messages.some(message => message.type === 'call'
                && !(message.target === 'tool' ? tools : globals).has(message.name))) {
                throw new Error('Codemode process requested an undeclared capability');
              }
              // Do not wait for one tool to finish before admitting the next.
              void exchange(messages).then(reply => child.write(`${JSON.stringify({ id, reply })}\n`)).catch(() => child.close());
            }
          }
          const [code] = await Promise.all([exited, relay()]);
          if (code !== 0) throw new Error(`Codemode process exited with code ${code}`);
        } finally {
          child.close();
        }
      } finally {
        lines.close();
      }
    },
  };
}

if (import.meta.main) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    if (!first.done) {
      let id = 0;
      const pending = new Map<number, (reply: CodemodeRemoteReply) => void>();
      async function receive() {
        for await (const line of lines) {
          const { id, reply } = JSON.parse(line) as { id: number; reply: CodemodeRemoteReply };
          pending.get(id)!(reply);
          pending.delete(id);
        }
      }
      await Promise.race([
        receive(),
        serveCodemodeRemote(JSON.parse(first.value), messages => new Promise(resolve => {
          const key = ++id;
          pending.set(key, resolve);
          process.stdout.write(`${JSON.stringify({ id: key, messages })}\n`);
        }), { wasm: loadQuickJSWasm() }),
      ]);
    }
  } finally {
    input.close();
    process.stdin.pause();
  }
}
