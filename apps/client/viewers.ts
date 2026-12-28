import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { BrowserInput, ViewerRequest, ViewerResponse } from '../../packages/protocol/viewer.ts';

type Viewer = {
  agent: string;
  device: string;
  source: WebSocket;
  peer: WebSocket;
  awaiting: boolean;
  browser: boolean;
  close: (reason?: string) => void;
};
const viewers = new Map<string, Viewer>();

export function activeViewer(agent: string, device: string, kind: 'browser' | 'device') {
  return [...viewers.values()].find(viewer => viewer.agent === agent && viewer.device === device &&
    viewer.browser === (kind === 'browser') && viewer.peer.readyState === WebSocket.OPEN)?.peer;
}

export function revokeViewers(device: string, grants?: string[]) {
  for (const viewer of viewers.values()) {
    if (viewer.device === device && !grants?.includes(viewer.agent)) viewer.close('Access revoked');
  }
}

export function viewerResponse(source: WebSocket, message: ViewerResponse) {
  const viewer = viewers.get(message.id);
  if (!viewer || viewer.source !== source) return;
  if (message.type === 'viewerExit') return viewer.close(message.error || 'Viewer ended');
  if (viewer.awaiting || viewer.peer.readyState !== WebSocket.OPEN) return;
  viewer.awaiting = true;
  viewer.peer.send(JSON.stringify(message));
}

// One private viewer per agent. No frames or keyboard events enter the conversation.
export function openViewer(peer: WebSocket, agent: string, device: string, source: WebSocket, browser: boolean) {
  for (const viewer of viewers.values()) {
    if (viewer.agent === agent) viewer.close('Viewer opened on another device');
  }
  const id = randomUUID();
  let timer: NodeJS.Timeout | undefined;
  const command = (request: ViewerRequest) => source.send(JSON.stringify(request));
  function close(reason?: string) {
    if (!viewers.delete(id)) return;
    clearTimeout(timer);
    source.off('close', disconnected);
    if (browser && source.readyState === WebSocket.OPEN) command({ type: 'viewerClose', id });
    if (peer.readyState === WebSocket.OPEN) {
      peer.send(JSON.stringify({ type: 'viewerExit', id, error: reason }));
      peer.close();
    }
  }
  const disconnected = () => close('Viewer source disconnected');
  function requestFrame() {
    if (source.readyState !== WebSocket.OPEN) return disconnected();
    source.send(JSON.stringify({ type: 'deviceFrame', id: agent, requestId: id }));
  }
  const viewer: Viewer = { agent, device, peer, source, browser, awaiting: false, close };
  viewers.set(id, viewer);
  source.once('close', disconnected);
  peer.once('close', () => close());
  peer.on('message', (data, binary) => {
    if (!viewers.has(id) || source.readyState !== WebSocket.OPEN) return;
    if (binary) return close('Invalid viewer input');
    let event: BrowserInput;
    try { event = JSON.parse(data.toString()); } catch { return close('Invalid viewer input'); }
    if (event?.type === 'ack') {
      if (!viewer.awaiting) return;
      viewer.awaiting = false;
      if (!browser) {
        timer = setTimeout(requestFrame, 750);
        return;
      }
    } else if (!browser || (event?.type !== 'input_mouse' && event?.type !== 'input_keyboard')) {
      return close('Invalid viewer input');
    }
    command({ type: 'viewerInput', id, event });
  });
  if (browser) command({ type: 'viewerOpen', id });
  else requestFrame();
}
