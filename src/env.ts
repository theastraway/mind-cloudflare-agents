import { MindClient, type MindClientOptions } from './client.js';

/** Worker bindings this package reads. Add `MIND_API_KEY` as a secret: `npx wrangler secret put MIND_API_KEY`. */
export interface MindEnv {
  MIND_API_KEY?: string;
  MIND_BASE_URL?: string;
}

export interface MindConfig extends Partial<MindClientOptions> {
  /**
   * MIND API key (starts with `mind_`). Defaults to `env.MIND_API_KEY`, then `process.env.MIND_API_KEY`.
   * Create one at https://m-i-n-d.ai → Settings → Developer → API Keys.
   */
  apiKey?: string;
  /** The Worker `env` (for example `this.env` inside an Agent). Used to find `MIND_API_KEY` and `MIND_BASE_URL`. */
  env?: MindEnv | Record<string, unknown>;
  /** Use an existing client instead of creating one. */
  client?: MindClient;
}

/** Reads a variable from `process.env` when it exists (Node, or Workers with `nodejs_compat`). */
export function processEnv(name: string): string | undefined {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const v = p?.env?.[name];
  return v ? v : undefined;
}

function fromEnv(env: MindConfig['env'], name: keyof MindEnv): string | undefined {
  const v = (env as Record<string, unknown> | undefined)?.[name];
  return typeof v === 'string' && v ? v : processEnv(name);
}

/** The API key to use: explicit `apiKey`, then `env.MIND_API_KEY`, then `process.env.MIND_API_KEY`. */
export function resolveApiKey(config: MindConfig = {}): string | undefined {
  return config.apiKey || fromEnv(config.env, 'MIND_API_KEY');
}

/** Builds a MindClient from config, or throws a clear error when no key is configured. */
export function resolveClient(config: MindConfig = {}): MindClient {
  if (config.client) return config.client;
  const apiKey = resolveApiKey(config);
  if (!apiKey) {
    throw new Error(
      'MIND API key missing: pass { apiKey }, or set the MIND_API_KEY secret (npx wrangler secret put MIND_API_KEY) and pass { env: this.env }. Create a key at https://m-i-n-d.ai/developer',
    );
  }
  const { env, client: _client, ...rest } = config;
  return new MindClient({ ...rest, apiKey, baseUrl: config.baseUrl ?? fromEnv(env, 'MIND_BASE_URL') });
}
