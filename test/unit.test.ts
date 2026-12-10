import { describe, expect, it, vi } from 'vitest';
import {
  MIND_MCP_URL,
  MindApiError,
  MindClient,
  MindMemory,
  connectMindMcp,
  isTransient,
  memoryQueue,
  mindTools,
  renderContext,
  resolveApiKey,
  sqlQueue,
  type McpCapableAgent,
  type SqlCapable,
} from '../src/index.js';

type Call = { url: string; method: string; headers: Record<string, string>; body: any };

/** A fake fetch: each call takes the next scripted reply ('down' = network error). */
function fakeFetch(replies: Array<{ status: number; body?: unknown } | 'down'>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const r = replies.length > 1 ? replies.shift()! : replies[0];
    if (r === 'down') throw new TypeError('fetch failed');
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const ok = (body: unknown = {}) => ({ status: 200, body });

/** In-memory stand-in for the Agent's `this.sql` tagged template (enough SQL for sqlQueue). */
function fakeSqlAgent(): SqlCapable & { rows: Map<number, string> } {
  const rows = new Map<number, string>();
  let next = 1;
  return {
    rows,
    sql(strings: TemplateStringsArray, ...values: any[]): any[] {
      const q = strings.join('?');
      if (q.startsWith('CREATE TABLE')) return [];
      if (q.startsWith('INSERT')) {
        rows.set(next++, values[0]);
        return [];
      }
      if (q.startsWith('SELECT')) return [...rows].sort((a, b) => a[0] - b[0]).map(([id, payload]) => ({ id, payload }));
      if (q.startsWith('DELETE')) {
        rows.delete(values[0]);
        return [];
      }
      throw new Error(`unexpected sql ${q}`);
    },
  };
}

describe('MindClient', () => {
  it('sends the key as X-API-Key and parses JSON', async () => {
    const f = fakeFetch([ok({ response: 'hi' })]);
    const c = new MindClient({ apiKey: 'mind_test', fetch: f.fetch });
    expect(await c.query({ query: 'q', retrieve_only: true })).toEqual({ response: 'hi' });
    expect(f.calls[0].url).toBe('https://m-i-n-d.ai/developer/v1/query');
    expect(f.calls[0].headers['X-API-Key']).toBe('mind_test');
    expect(f.calls[0].headers['User-Agent']).toBe('@astramindapp/cloudflare-agents');
  });

  it('retries network errors and 503s with backoff, then succeeds', async () => {
    const f = fakeFetch(['down', { status: 503, body: 'busy' }, ok({ entry_id: 'e1' })]);
    const c = new MindClient({ apiKey: 'k', fetch: f.fetch, retryDelayMs: 1 });
    expect(await c.createEntry({ content: 'x' })).toEqual({ entry_id: 'e1' });
    expect(f.calls).toHaveLength(3);
  });

  it('does not retry a 400 or 401', async () => {
    const f = fakeFetch([{ status: 401, body: 'bad key' }]);
    const c = new MindClient({ apiKey: 'k', fetch: f.fetch, retryDelayMs: 1 });
    await expect(c.createEntry({ content: 'x' })).rejects.toMatchObject({ status: 401 });
    expect(f.calls).toHaveLength(1);
  });

  it('gives up after `retries` and throws the last error', async () => {
    const f = fakeFetch([{ status: 502, body: 'gw' }]);
    const c = new MindClient({ apiKey: 'k', fetch: f.fetch, retries: 1, retryDelayMs: 1 });
    await expect(c.query({ query: 'q' })).rejects.toBeInstanceOf(MindApiError);
    expect(f.calls).toHaveLength(2);
  });

  it('classifies transient errors', () => {
    expect(isTransient(new TypeError('fetch failed'))).toBe(true);
    expect(isTransient(new MindApiError(500, ''))).toBe(true);
    expect(isTransient(new MindApiError(429, ''))).toBe(true);
    expect(isTransient(new MindApiError(401, ''))).toBe(false);
    expect(isTransient(new MindApiError(422, ''))).toBe(false);
  });
});

describe('key resolution', () => {
  it('prefers apiKey, then the Worker env, then process.env', () => {
    const prev = process.env.MIND_API_KEY;
    process.env.MIND_API_KEY = 'from_process';
    try {
      expect(resolveApiKey({ apiKey: 'explicit', env: { MIND_API_KEY: 'from_env' } })).toBe('explicit');
      expect(resolveApiKey({ env: { MIND_API_KEY: 'from_env' } })).toBe('from_env');
      expect(resolveApiKey({ env: {} })).toBe('from_process');
    } finally {
      if (prev === undefined) delete process.env.MIND_API_KEY;
      else process.env.MIND_API_KEY = prev;
    }
  });

  it('fails with a helpful message only when memory is used without a key', async () => {
    const prev = process.env.MIND_API_KEY;
    delete process.env.MIND_API_KEY;
    try {
      const m = new MindMemory({ env: {} });
      await expect(m.recall('q')).rejects.toThrow(/MIND_API_KEY/);
    } finally {
      if (prev !== undefined) process.env.MIND_API_KEY = prev;
    }
  });
});

describe('MindMemory', () => {
  const mem = (f: ReturnType<typeof fakeFetch>, extra: Record<string, unknown> = {}) =>
    new MindMemory({ apiKey: 'k', fetch: f.fetch, retries: 0, ...extra });

  it('remember stores a tagged private entry', async () => {
    const f = fakeFetch([ok({ entry_id: 'e1', title: 't' })]);
    const r = await mem(f, { folder: 'Agents/CF' }).remember('Alice likes teal', { title: 't', tags: ['x'] });
    expect(r).toEqual({ stored: true, queued: false, id: 'e1' });
    expect(f.calls[0].url).toMatch(/\/developer\/v1\/entries$/);
    expect(f.calls[0].body).toEqual({ content: 'Alice likes teal', title: 't', tags: ['cloudflare-agents', 'x'], folder: 'Agents/CF' });
  });

  it('queues writes while MIND is down and replays them in order before the next write', async () => {
    const f = fakeFetch(['down']);
    const errors: string[] = [];
    const m = mem(f, { onError: (_e: unknown, op: string) => errors.push(op) });
    expect(await m.remember('one')).toEqual({ stored: false, queued: true, id: null });
    expect(await m.remember('two')).toEqual({ stored: false, queued: true, id: null });
    expect(await m.pending()).toBe(2);
    expect(errors).toContain('remember');

    f.calls.length = 0;
    (f.fetch as any).mockImplementation(async (url: string, init: RequestInit) => {
      f.calls.push({ url, method: String(init.method), headers: {}, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ entry_id: `id-${f.calls.length}` }), { status: 200 });
    });
    expect(await m.remember('three')).toEqual({ stored: true, queued: false, id: 'id-3' });
    expect(f.calls.map(c => c.body.content)).toEqual(['one', 'two', 'three']);
    expect(f.calls[0].body.queuedAt).toBeUndefined();
    expect(await m.pending()).toBe(0);
  });

  it('flush reports sent, dropped and remaining', async () => {
    const f = fakeFetch(['down']);
    const m = mem(f);
    await m.remember('a');
    await m.remember('b');
    await m.remember('c');
    (f.fetch as any)
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response('invalid', { status: 422 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await m.flush()).toEqual({ sent: 1, dropped: 1, remaining: 1 });
    expect(await m.pending()).toBe(1);
  });

  it('keeps the queue and throws when the key is rejected', async () => {
    const f = fakeFetch(['down']);
    const m = mem(f);
    await m.remember('a');
    (f.fetch as any).mockResolvedValue(new Response('bad key', { status: 401 }));
    await expect(m.remember('b')).rejects.toMatchObject({ status: 401 });
    expect(await m.pending()).toBe(1);
  });

  it('strict mode throws instead of queuing', async () => {
    const f = fakeFetch(['down']);
    await expect(mem(f, { strict: true }).remember('a')).rejects.toThrow('fetch failed');
  });

  it('serializes concurrent writes', async () => {
    const order: string[] = [];
    const f = fakeFetch([ok()]);
    (f.fetch as any).mockImplementation(async (_u: string, init: RequestInit) => {
      const c = JSON.parse(String(init.body)).content;
      order.push(`start ${c}`);
      await new Promise(r => setTimeout(r, c === 'a' ? 20 : 1));
      order.push(`end ${c}`);
      return new Response('{}', { status: 200 });
    });
    const m = mem(f);
    await Promise.all([m.remember('a'), m.remember('b')]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('recall is retrieve-only, wraps the text, and fails open', async () => {
    const f = fakeFetch([ok({ response: 'Alice likes teal.' })]);
    const m = mem(f);
    const text = await m.recall('What does Alice like?', { mode: 'naive' });
    expect(text).toContain('<mind_memory>');
    expect(text).toContain('Alice likes teal.');
    expect(f.calls[0].body).toEqual({ query: 'What does Alice like?', retrieve_only: true, max_context_tokens: 4000, mode: 'naive' });
    expect(await m.recall('q', { raw: true })).toBe('Alice likes teal.');

    const down = mem(fakeFetch(['down']));
    expect(await down.recall('q')).toBe('');
    await expect(mem(fakeFetch(['down']), { failOpen: false }).recall('q')).rejects.toThrow();
    expect(await mem(fakeFetch([ok({ response: '  ' })])).recall('q')).toBe('');
  });

  it('loadContext renders sections and fails open', async () => {
    const f = fakeFetch([
      ok({ sections: [{ section: 'user', status: 'ok', items: [{ text: 'Name: Alice', date: '2026-12-01' }] }, { section: 'rules', items: [] }] }),
    ]);
    const m = mem(f);
    expect(await m.loadContext({ forTask: 'book a flight', sections: ['user', 'rules'] })).toBe('## USER\n- Name: Alice [2026-12-01]');
    expect(f.calls[0].body).toEqual({ for_task: 'book a flight', sections: ['user', 'rules'] });
    expect(await mem(fakeFetch(['down'])).loadContext()).toBe('');
  });

  it('renderContext skips empty sections', () => {
    expect(renderContext({ sections: [{ section: 'recent', items: [{ text: ' did x ' }] }] })).toBe('## RECENT\n- did x');
    expect(renderContext({})).toBe('');
  });
});

describe('queues', () => {
  it('memoryQueue keeps order and removes by id', () => {
    const q = memoryQueue();
    q.add({ content: 'a', queuedAt: 't' });
    q.add({ content: 'b', queuedAt: 't' });
    const [a] = q.list() as any[];
    q.remove(a.id);
    expect((q.list() as any[]).map(w => w.content)).toEqual(['b']);
  });

  it('sqlQueue persists writes in the agent SQLite and survives a new MindMemory (restart)', async () => {
    const agent = fakeSqlAgent();
    const down = fakeFetch(['down']);
    await new MindMemory({ apiKey: 'k', fetch: down.fetch, retries: 0, queue: sqlQueue(agent) }).remember('persist me');
    expect(agent.rows.size).toBe(1);

    const up = fakeFetch([ok({ entry_id: 'e9' })]);
    const after = new MindMemory({ apiKey: 'k', fetch: up.fetch, retries: 0, queue: sqlQueue(agent) });
    expect(await after.pending()).toBe(1);
    expect(await after.flush()).toEqual({ sent: 1, dropped: 0, remaining: 0 });
    expect(up.calls[0].body.content).toBe('persist me');
    expect(agent.rows.size).toBe(0);
  });

  it('sqlQueue drops corrupt rows', () => {
    const agent = fakeSqlAgent();
    agent.sql`CREATE TABLE x`;
    agent.rows.set(1, '{not json');
    expect(sqlQueue(agent).list()).toEqual([]);
    expect(agent.rows.size).toBe(0);
  });
});

describe('mindTools', () => {
  it('exposes mind_remember, mind_query and mind_context backed by MindMemory', async () => {
    const f = fakeFetch([ok({ entry_id: 'e1' }), ok({ response: 'teal' }), ok({ sections: [{ section: 'user', items: [{ text: 'Alice' }] }] })]);
    const tools = mindTools({ apiKey: 'k', fetch: f.fetch, retries: 0 });
    expect(Object.keys(tools)).toEqual(['mind_remember', 'mind_query', 'mind_context']);
    const opts = { toolCallId: '1', messages: [] } as any;
    expect(await tools.mind_remember.execute!({ content: 'x' }, opts)).toEqual({ stored: true, queued: false, id: 'e1' });
    expect(await tools.mind_query.execute!({ query: 'colour?' }, opts)).toEqual({ context: 'teal' });
    expect(await tools.mind_context.execute!({ sections: ['user'] }, opts)).toEqual({ context: '## USER\n- Alice' });
  });

  it('accepts an existing MindMemory', () => {
    const m = new MindMemory({ apiKey: 'k' });
    expect(Object.keys(mindTools(m))).toHaveLength(3);
  });
});

describe('connectMindMcp', () => {
  it('adds the MIND MCP server with a bearer key over streamable HTTP', async () => {
    const addMcpServer = vi.fn(async () => ({ id: 'mind', state: 'ready' }));
    const agent: McpCapableAgent = { addMcpServer };
    expect(await connectMindMcp(agent, { env: { MIND_API_KEY: 'mind_k' } })).toEqual({ id: 'mind', state: 'ready' });
    expect(addMcpServer).toHaveBeenCalledWith('mind', MIND_MCP_URL, {
      id: 'mind',
      transport: { type: 'streamable-http', headers: { Authorization: 'Bearer mind_k' } },
    });
    expect(MIND_MCP_URL).toBe('https://www.m-i-n-d.ai/mcp');
  });

  it('honours a custom url and name, and throws without a key', async () => {
    const addMcpServer = vi.fn(async () => ({ id: 'x', state: 'ready' }));
    await connectMindMcp({ addMcpServer }, { apiKey: 'k', url: 'https://example.com/mcp', name: 'memory', id: 'x' });
    expect(addMcpServer).toHaveBeenCalledWith('memory', 'https://example.com/mcp', expect.objectContaining({ id: 'x' }));
    const prev = process.env.MIND_API_KEY;
    delete process.env.MIND_API_KEY;
    try {
      await expect(connectMindMcp({ addMcpServer }, { env: {} })).rejects.toThrow(/MIND API key missing/);
    } finally {
      if (prev !== undefined) process.env.MIND_API_KEY = prev;
    }
  });
});
