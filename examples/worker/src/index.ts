/**
 * Example: a Cloudflare Agent with MIND long-term memory.
 *
 *   npx wrangler secret put MIND_API_KEY
 *   npx wrangler deploy
 *
 *   curl -X POST https://<worker>/agents/memory-agent/alice/remember -d 'Alice prefers window seats.'
 *   curl "https://<worker>/agents/memory-agent/alice/recall?q=What%20seat%20does%20Alice%20like%3F"
 *   curl https://<worker>/agents/memory-agent/alice/context
 *   curl https://<worker>/agents/memory-agent/alice/tools
 */
import { Agent, routeAgentRequest } from 'agents';
import { MindMemory, connectMindMcp, mindTools, sqlQueue } from '@astramindapp/cloudflare-agents';

export interface Env {
  MIND_API_KEY: string;
  MemoryAgent: DurableObjectNamespace<MemoryAgent>;
}

export class MemoryAgent extends Agent<Env> {
  // Pending writes live in this agent's SQLite, so an outage never loses a memory.
  memory = new MindMemory({ env: this.env, queue: sqlQueue(this), tags: ['example-worker'] });

  async onStart() {
    // Send anything queued during an earlier outage.
    await this.memory.flush().catch(() => undefined);
    // Optional: every MIND tool over MCP, available as this.mcp.getAITools().
    await connectMindMcp(this, { env: this.env }).catch(err => console.warn('MIND MCP not connected', err));
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.split('/').pop();

    if (action === 'remember' && request.method === 'POST') {
      return Response.json(await this.memory.remember(await request.text(), { title: 'Note from example worker' }));
    }
    if (action === 'recall') {
      return new Response(await this.memory.recall(url.searchParams.get('q') ?? ''));
    }
    if (action === 'context') {
      return new Response(await this.memory.loadContext({ sections: ['user', 'priorities'] }));
    }
    if (action === 'tools') {
      // Pass either set to streamText / generateText from the AI SDK.
      const local = Object.keys(mindTools(this.memory));
      const remote = Object.keys(this.mcp.getAITools());
      return Response.json({ local, remote, pending: await this.memory.pending() });
    }
    return new Response('Not found', { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (await routeAgentRequest(request, env)) ?? new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
