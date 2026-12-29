import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import WebSocket from 'ws';
import type { BrowserInput, ViewerResponse } from '../../packages/protocol/viewer.ts';
import { makeGuestTools } from './tools.ts';

type StreamStatus = { enabled: boolean; connected: boolean; port: number | null };

async function browserStreamPort() {
  const { cwd, env, connection } = makeGuestTools();
  const remote = env();
  const command = ['/usr/local/bin/agent-browser', '--session', 'default', '--json'];

  async function run<T>(args: string[], timeout: number) {
    let output = '';
    const result = await remote.exec([...command, ...args], {
      cwd, timeout,
      onOutput(text, _ctx, { stream }) { if (stream === 'stdout') output += text; },
    }, context);
    if (!result.ok || result.value.exitCode !== 0) return;
    const reply: { success: boolean; data: T } = JSON.parse(output);
    if (reply.success) return reply.data;
  }

  try {
    let status = await run<StreamStatus>(['stream', 'enable'], 10);
    if (!status) throw new Error('Could not enable browser stream');
    if (!status.connected) {
      // This starts a blank browser when needed and never navigates an existing tab.
      if (!await run(['tab', 'list'], 30)) throw new Error('Could not start browser');
      status = await run<StreamStatus>(['stream', 'enable'], 10);
    }
    const port = status?.port;
    if (!status?.enabled || !status.connected || port == null || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Browser stream is unavailable');
    }

    // Resize stock headless Chromium in place. Leave custom and mobile sizes alone.
    const viewport = await run<{ result: boolean }>(['eval', `window === window.top &&
      outerWidth === 1280 && outerHeight === 720 && innerWidth === 1280 && innerHeight === 633 &&
      devicePixelRatio === 1 && navigator.maxTouchPoints === 0`], 5);
    if (viewport?.result === true) await run(['set', 'viewport', '1280', '900'], 5);
    return port;
  } finally {
    await connection.close();
  }
}

type Viewer = {
  socket?: WebSocket;
  awaiting?: number;
  leftDown?: boolean;
  close(error?: string): void;
};

export function guestBrowser(send: (message: ViewerResponse) => void) {
  const viewers = new Map<string, Viewer>();
  let opening: Promise<number> | undefined;

  async function open(id: string) {
    if (viewers.has(id)) return;
    let firstFrame: ReturnType<typeof setTimeout> | undefined;
    const viewer: Viewer = {
      close(error) {
        if (viewers.get(id) !== viewer) return;
        viewers.delete(id);
        clearTimeout(firstFrame);
        viewer.socket?.terminate();
        send({ type: 'viewerExit', id, error });
      },
    };
    viewers.set(id, viewer);

    try {
      opening ??= browserStreamPort().finally(() => { opening = undefined; });
      const port = await opening;
      if (viewers.get(id) !== viewer) return;

      // Agent-browser keeps only the latest frame while waiting for the renderer's ack.
      const socket = new WebSocket(`ws://127.0.0.1:${port}/?pacing=ack&maxFps=8`, {
        handshakeTimeout: 5000, maxPayload: 8 * 1024 * 1024,
      });
      viewer.socket = socket;
      socket.on('error', () => viewer.close('Browser stream connection failed'));
      socket.on('close', () => viewer.close('Browser stream disconnected'));
      firstFrame = setTimeout(() => viewer.close('Browser did not send a frame'), 10_000);
      socket.on('message', (raw, binary) => {
        if (binary || viewers.get(id) !== viewer) return;
        let message;
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return viewer.close('Invalid browser stream message');
        }
        if (message?.type === 'status' && message.connected === false) return viewer.close('Browser disconnected');
        if (message?.type !== 'frame' || viewer.awaiting !== undefined) return;
        const { seq, data, metadata } = message;
        const width = metadata?.deviceWidth;
        const height = metadata?.deviceHeight;
        if (!Number.isSafeInteger(seq) || typeof data !== 'string' || !data.startsWith('/9j/') ||
            !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
          return viewer.close('Invalid browser frame');
        }
        clearTimeout(firstFrame);
        viewer.awaiting = seq;
        send({ type: 'viewerFrame', id, data, width, height });
      });
    } catch {
      viewer.close('Could not open browser stream');
    }
  }

  return {
    open,
    input(id: string, event: BrowserInput) {
      const viewer = viewers.get(id);
      if (!viewer || viewer.socket?.readyState !== WebSocket.OPEN) return;
      const socket = viewer.socket;
      if (event.type === 'ack') {
        const seq = viewer.awaiting;
        if (seq === undefined) return;
        viewer.awaiting = undefined;
        socket.send(JSON.stringify({ type: 'ack', seq }));
      } else if (event.type === 'input_mouse') {
        const { type, eventType, x, y, deltaX, deltaY } = event;
        const click = eventType === 'mousePressed' || eventType === 'mouseReleased';
        const button = event.button === 'left' || (event.button === undefined && click) ? 'left' : 'none';
        if (click && button === 'left') viewer.leftDown = eventType === 'mousePressed';
        const clickCount = event.clickCount ?? (click ? 1 : 0);
        socket.send(JSON.stringify({ type, eventType, x, y, button, buttons: viewer.leftDown ? 1 : 0, clickCount, deltaX, deltaY }));
      } else if (event.type === 'input_keyboard') {
        const { type, eventType, key, code, text, modifiers } = event;
        socket.send(JSON.stringify({ type, eventType, key, code, text, modifiers }));
      }
    },
    close(id: string) {
      viewers.get(id)?.close();
    },
    closeAll() {
      for (const viewer of viewers.values()) viewer.close();
    },
  };
}
