export type McpServer = { name: string; url: string; hasToken: boolean };

export type McpRequest =
  | { action: 'list' }
  // Omit token to keep it at the same URL. Use null to remove it.
  | { action: 'set'; name: string; url: string; token?: string | null }
  | { action: 'remove'; name: string }
  | { action: 'test'; name: string };

export type McpResult = { servers: McpServer[] } | { tools: string[] } | { error: string };
