# @astramindapp/cloudflare-agents

[![npm](https://img.shields.io/npm/v/@astramindapp/cloudflare-agents)](https://www.npmjs.com/package/@astramindapp/cloudflare-agents)
[![CI](https://github.com/theastraway/mind-cloudflare-agents/actions/workflows/ci.yml/badge.svg)](https://github.com/theastraway/mind-cloudflare-agents/actions/workflows/ci.yml)

Long-term memory for [Cloudflare Agents](https://developers.cloudflare.com/agents/), backed by [MIND](https://m-i-n-d.ai).

An Agent's own state lives in its Durable Object. This package adds memory that outlives one agent instance: facts, preferences and decisions shared across agents, sessions and tools (Claude, Cursor, ChatGPT and any other MCP client connected to the same MIND account).

- **`MindMemory`**: `remember`, `recall` (retrieve-only search, no MIND credits) and `loadContext` (who the user is, their rules, priorities and recent activity).
- **Built for outages.** Requests retry with backoff. If MIND stays unreachable, writes wait in the Agent's own SQLite (`sqlQueue(this)`) and are sent in order on the next write or `flush()`, even after hibernation or a deploy. Reads fail open and return `''`, so a MIND outage never breaks a chat turn.
- **`mindTools()`**: `mind_remember`, `mind_query` and `mind_context` as AI SDK tools for `streamText` / `generateText`.
- **`connectMindMcp(this)`**: one call to connect the MIND remote MCP server with your API key (no OAuth round trip). All MIND tools then come from `this.mcp.getAITools()`.

## Install

```sh
npm install @astramindapp/cloudflare-agents agents ai zod
npx wrangler secret put MIND_API_KEY   # create a key at m-i-n-d.ai → Settings → Developer → API Keys
```

## Use

```ts
import { Agent } from 'agents';
import { MindMemory, sqlQueue } from '@astramindapp/cloudflare-agents';

export class SupportAgent extends Agent<Env> {
  memory = new MindMemory({ env: this.env, queue: sqlQueue(this) });

  async onStart() {
    await this.memory.flush(); // send anything queued during an earlier outage
  }

  async onRequest(request: Request) {
    const question = await request.text();
    const context = await this.memory.recall(question); // '' when nothing matched or MIND is down
    // ...call your model with `context` in the system prompt...
    await this.memory.remember(`Customer asked: ${question}`, { title: 'Support question' });
    return new Response('ok');
  }
}
```

### As AI SDK tools

```ts
import { streamText } from 'ai';
import { mindTools } from '@astramindapp/cloudflare-agents';

const result = streamText({
  model,
  system: await this.memory.loadContext({ forTask: 'customer support' }),
  messages,
  tools: { ...mindTools(this.memory) },
});
```

### Every MIND tool over MCP

```ts
import { connectMindMcp } from '@astramindapp/cloudflare-agents';

async onStart() {
  await connectMindMcp(this, { env: this.env }); // https://www.m-i-n-d.ai/mcp, Bearer MIND_API_KEY
}

// later
streamText({ model, messages, tools: this.mcp.getAITools() });
```

The Agents SDK saves MCP server options, including this header, in the Agent's own Durable Object storage.

A full Worker is in [`examples/worker`](examples/worker).

## API

### `new MindMemory(options)`

| Option | Default | |
| --- | --- | --- |
| `env` | | The Worker `env`; `MIND_API_KEY` and `MIND_BASE_URL` are read from it |
| `apiKey` | `env.MIND_API_KEY`, then `process.env.MIND_API_KEY` | MIND API key (`mind_...`) |
| `queue` | in-memory | Where writes wait while MIND is unreachable. Use `sqlQueue(this)` in an Agent |
| `tags` | `['cloudflare-agents']` | Tags on every remembered entry (replaces the default) |
| `folder` | MIND files it | Folder id, name or `Parent/Child` path for entries |
| `failOpen` | `true` | Reads return `''` instead of throwing when MIND is unreachable |
| `strict` | `false` | Writes throw instead of queuing |
| `retries` / `retryDelayMs` | `2` / `250` | Retries on network errors and 408/429/502/503/504, exponential backoff |
| `maxContextTokens` | `4000` | Token budget for `recall` |
| `onError` | | Called with every error that was swallowed |

- `remember(content, { title?, tags?, folder? })` → `{ stored, queued, id }`
- `recall(query, { mode?, maxContextTokens?, raw? })` → text wrapped in `<mind_memory>` (or `''`)
- `loadContext({ forTask?, sections?, maxTokens? })` → prompt-ready text (or `''`)
- `flush()` → `{ sent, dropped, remaining }`; `pending()` → number of queued writes
- `mind` → the underlying `MindClient` for any other [MIND REST endpoint](https://m-i-n-d.ai/developer)

Queued writes are kept when MIND answers 401/403 (fix the key and they go through). A write MIND rejects as invalid (another 4xx) is dropped and reported to `onError`.

## Development

```sh
npm install
npm run typecheck && npm test
MIND_TEST_API_KEY=mind_... npm run test:live   # real API; deletes what it creates
```

## License

MIT © Astra AI
