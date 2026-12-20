export type ImageModel = { provider: string; modelId: string };
export type Picture = { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string };
export type ImageRef = { id: string; name: string };
export type EnvironmentRequest = { action: 'list' } | { action: 'set'; name: string; value: string } | { action: 'remove'; name: string };
export type EnvironmentResult = { names: string[] } | { error: string };
