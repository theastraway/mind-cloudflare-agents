/**
 * Live test against the real MIND API. Runs only when MIND_TEST_API_KEY (CI) or
 * MIND_SESSION_API_KEY (local) is set. The key is never printed. Everything it creates is deleted.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { MIND_MCP_URL, MindApiError, MindClient, MindMemory, connectMindMcp, mindTools, sqlQueue } from '../src/index.js';

const apiKey = process.env.MIND_TEST_API_KEY || process.env.MIND_SESSION_API_KEY;
const baseUrl = process.env.MIND_BASE_URL;
const run = `cfagents-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function gone(p: Promise<unknown>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch (e) {
    return e instanceof MindApiError && (e.status === 404 || e.status === 410);
  }
}

/** Minimal in-memory `this.sql`, standing in for the Durable Object's SQLite. */
function sqlAgent() {
  const rows = new Map<number, string>();
  let next = 1;
  return {
    sql(strings: TemplateStringsArray, ...values: any[]): any[] {
      const q = strings.join('?');
      if (q.startsWith('INSERT')) rows.set(next++, values[0]);
      if (q.startsWith('DELETE')) rows.delete(values[0]);
      if (q.startsWith('SELECT')) return [...rows].map(([id, payload]) => ({ id, payload }));
      return [];
    },
  };
}

async function mcpCall(method: string, params: unknown, id: number) {
  const res = await fetch(MIND_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  const json = text.trim().startsWith('{')
    ? JSON.parse(text)
    : JSON.parse(text.split('\n').find(l => l.startsWith('data:'))!.slice(5));
  return { status: res.status, json };
}

describe.skipIf(!apiKey)('live MIND API', () => {
  const client = new MindClient({ apiKey: apiKey!, baseUrl });
  const created: string[] = [];

  afterAll(async () => {
    if (!apiKey) return;
    const leftovers = await client.searchEntries(run, 50).catch(() => ({ entries: [] }));
    for (const e of leftovers.entries ?? []) {
      const id = (e.entry_id ?? e.id) as string;
      if (id && !created.includes(id)) created.push(id);
    }
    const stuck: string[] = [];
    for (const id of created) {
      await client.deleteEntry(id).catch(() => undefined);
      if (!(await gone(client.getEntry(id)))) stuck.push(id);
    }
    expect(stuck).toEqual([]);
  });

  it('remembers, recalls and loads context', async () => {
    const memory = new MindMemory({ apiKey, baseUrl, failOpen: false, strict: true, tags: ['live-test'] });
    const r = await memory.remember(`Cloudflare Agents live test ${run}: the test user prefers window seats.`, {
      title: `Cloudflare Agents live test ${run}`,
    });
    expect(r.stored).toBe(true);
    expect(r.id).toBeTruthy();
    created.push(r.id!);
    const entry = await client.getEntry(r.id!);
    expect(entry.tags).toEqual(['live-test']); // custom tags replace the default 'cloudflare-agents'

    expect(typeof (await memory.recall('What seat does the test user prefer?'))).toBe('string');
    expect(typeof (await memory.loadContext({ sections: ['user'] }))).toBe('string');
  });

  it('queues a write while MIND is unreachable and replays it when MIND is back', async () => {
    const agent = sqlAgent();
    const down = new MindMemory({ apiKey, baseUrl: 'http://127.0.0.1:9', retries: 0, queue: sqlQueue(agent) });
    expect(await down.remember(`Queued during outage ${run}`, { title: `Queued ${run}` })).toEqual({
      stored: false,
      queued: true,
      id: null,
    });
    expect(await down.recall('anything')).toBe('');

    const up = new MindMemory({ apiKey, baseUrl, queue: sqlQueue(agent) });
    expect(await up.flush()).toEqual({ sent: 1, dropped: 0, remaining: 0 });
    const found = await client.searchEntries(`Queued ${run}`, 5);
    const ids = (found.entries ?? []).map(e => (e.entry_id ?? e.id) as string);
    created.push(...ids);
    expect(ids.length).toBeGreaterThan(0);
  });

  it('AI SDK tools work against the real API', async () => {
    const tools = mindTools({ apiKey, baseUrl, failOpen: false, strict: true });
    const opts = { toolCallId: 'live', messages: [] } as any;
    const stored: any = await tools.mind_remember.execute!({ content: `Tool live test ${run}`, title: `Tool live test ${run}` }, opts);
    expect(stored.stored).toBe(true);
    created.push(stored.id);
    const q: any = await tools.mind_query.execute!({ query: 'What did the tool live test store?' }, opts);
    expect(typeof q.context).toBe('string');
  });

  it('the MIND MCP server accepts the bearer header connectMindMcp sends', async () => {
    let sent: any;
    await connectMindMcp({ addMcpServer: async (_n, _u, o) => ((sent = o), { id: 'mind', state: 'ready' }) }, { apiKey });
    expect(sent.transport.headers.Authorization).toBe(`Bearer ${apiKey}`);

    const init = await mcpCall(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cloudflare-agents-live', version: '0' } },
      1,
    );
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe('mind');
    const list = await mcpCall('tools/list', {}, 2);
    expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining(['mind_query', 'mind_remember', 'mind_context']),
    );
  });
});
