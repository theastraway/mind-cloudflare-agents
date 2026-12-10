import { resolveApiKey, type MindConfig } from './env.js';

/** The MIND remote MCP server (Streamable HTTP). Accepts `Authorization: Bearer <MIND API key>`. */
export const MIND_MCP_URL = 'https://www.m-i-n-d.ai/mcp';

/** The part of a Cloudflare `Agent` that `connectMindMcp` uses. */
export interface McpCapableAgent {
  addMcpServer(
    serverName: string,
    url: string,
    options?: {
      id?: string;
      transport?: { headers?: HeadersInit; type?: 'sse' | 'streamable-http' | 'auto' };
    },
  ): Promise<{ id: string; state: string; authUrl?: string }>;
}

export interface ConnectMindMcpOptions extends Pick<MindConfig, 'apiKey' | 'env'> {
  /** Server name shown in the Agent's MCP state. Defaults to "mind". */
  name?: string;
  /** Stable server id, so a reconnect after hibernation reuses the same connection. Defaults to "mind". */
  id?: string;
  /** MCP endpoint. Defaults to https://www.m-i-n-d.ai/mcp (or `env.MIND_MCP_URL`). */
  url?: string;
}

/**
 * Connects the Agent to the MIND remote MCP server with your API key, so every MIND tool
 * (mind_query, mind_remember, mind_context, mind_todos, mind_crm and the rest) is available
 * through `this.mcp.getAITools()`.
 *
 * The key is sent as a bearer token, so no OAuth round trip is needed. Note the Agents SDK
 * stores MCP server options (including these headers) in the Agent's own Durable Object storage.
 *
 * @example
 * async onStart() {
 *   await connectMindMcp(this, { env: this.env });
 * }
 * // later: streamText({ model, messages, tools: this.mcp.getAITools() })
 */
export async function connectMindMcp(agent: McpCapableAgent, options: ConnectMindMcpOptions = {}) {
  const apiKey = resolveApiKey(options);
  if (!apiKey) {
    throw new Error(
      'MIND API key missing: pass { apiKey }, or set the MIND_API_KEY secret and pass { env: this.env }. Create a key at https://m-i-n-d.ai/developer',
    );
  }
  const envUrl = (options.env as Record<string, unknown> | undefined)?.MIND_MCP_URL;
  const url = options.url ?? (typeof envUrl === 'string' && envUrl ? envUrl : MIND_MCP_URL);
  return agent.addMcpServer(options.name ?? 'mind', url, {
    id: options.id ?? 'mind',
    transport: { type: 'streamable-http', headers: { Authorization: `Bearer ${apiKey}` } },
  });
}
