/**
 * Compile-time check (run by `npm run typecheck`): a real Cloudflare `Agent` satisfies the
 * structural types this package accepts, so `sqlQueue(this)` and `connectMindMcp(this)` type-check.
 */
import type { Agent } from 'agents';
import type { McpCapableAgent, SqlCapable } from '../src/index.js';

export function agentIsCompatible(agent: Agent<Record<string, unknown>>): [McpCapableAgent, SqlCapable] {
  return [agent, agent];
}
