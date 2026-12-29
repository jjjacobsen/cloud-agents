export type MouseInput = {
  type: 'input_mouse'; eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
  x: number; y: number; button?: 'left' | 'none'; clickCount?: number; deltaX?: number; deltaY?: number;
};
export type KeyInput = {
  type: 'input_keyboard'; eventType: 'keyDown' | 'keyUp' | 'char';
  key?: string; code?: string; text?: string; modifiers?: number;
};
export type BrowserInput = MouseInput | KeyInput | { type: 'ack' };
export type DeviceControl = { type: 'deviceControl'; enabled: boolean };
type DevicePoint = { x: number; y: number; width: number; height: number };
export type DeviceGesture = DevicePoint & (
  { type: 'deviceTap' } | { type: 'deviceSwipe'; endX: number; endY: number }
);

export function isDeviceGesture(value: unknown): value is DeviceGesture {
  if (!value || typeof value !== 'object') return false;
  const { type, x, y, width, height, endX, endY } = value as Partial<DevicePoint & {
    type: string; endX: number; endY: number;
  }>;
  const dimension = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= max;
  const coordinate = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 1;
  const fields = Object.keys(value).length;
  return dimension(width, 500) && dimension(height, 16_384) && coordinate(x) && coordinate(y) &&
    (type === 'deviceTap' && fields === 5 || type === 'deviceSwipe' && fields === 7 && coordinate(endX) && coordinate(endY));
}

// Coordinates are fractions of the displayed frame. Only the host knows the native pixel dimensions.
export type DeviceRequest = { id: string; requestId: string } & (
  { type: 'deviceFrame' | 'deviceClose' } | { type: 'deviceGesture'; event: DeviceGesture }
);

export type ViewerRequest =
  | { type: 'viewerOpen'; id: string }
  | { type: 'viewerClose'; id: string }
  | { type: 'viewerInput'; id: string; event: BrowserInput };
export type ViewerResponse =
  | { type: 'viewerFrame'; id: string; data: string; width: number; height: number; deviceControl?: boolean }
  | { type: 'viewerGesture'; id: string; error?: string }
  | { type: 'viewerExit'; id: string; error?: string };
