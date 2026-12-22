export type MouseInput = {
  type: 'input_mouse'; eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
  x: number; y: number; button?: 'left' | 'none'; clickCount?: number; deltaX?: number; deltaY?: number;
};
export type KeyInput = {
  type: 'input_keyboard'; eventType: 'keyDown' | 'keyUp' | 'char';
  key?: string; code?: string; text?: string; modifiers?: number;
};
export type BrowserInput = MouseInput | KeyInput | { type: 'ack' };
export type ViewerRequest =
  | { type: 'viewerOpen'; id: string }
  | { type: 'viewerClose'; id: string }
  | { type: 'viewerInput'; id: string; event: BrowserInput };
export type ViewerResponse =
  | { type: 'viewerFrame'; id: string; data: string; width: number; height: number }
  | { type: 'viewerExit'; id: string; error?: string };
