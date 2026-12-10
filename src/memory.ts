import { MindApiError, isTransient, type ContextSectionName, type MindClient, type QueryMode } from './client.js';
import { resolveClient, type MindConfig } from './env.js';
import { memoryQueue, type NewPendingWrite, type WriteQueue } from './queue.js';

export interface MindMemoryOptions extends MindConfig {
  /** Tags added to every entry `remember` stores. Defaults to `['cloudflare-agents']`. */
  tags?: string[];
  /** Folder (id, name or "Parent/Child" path) for remembered entries. Omit and MIND files them. */
  folder?: string;
  /**
   * Where writes wait while MIND is unreachable. Defaults to an in-memory queue.
   * Use `sqlQueue(this)` inside an Agent so pending writes survive hibernation and restarts.
   */
  queue?: WriteQueue;
  /** Reads (`recall`, `loadContext`) return '' instead of throwing when MIND is unreachable. Defaults to true. */
  failOpen?: boolean;
  /** Writes throw instead of queuing when MIND is unreachable. Defaults to false. */
  strict?: boolean;
  /** Token budget for `recall`. Defaults to 4000. */
  maxContextTokens?: number;
  /** Called with every error that was swallowed (queued write, failed-open read, dropped write). */
  onError?: (error: unknown, operation: 'remember' | 'recall' | 'loadContext' | 'flush') => void;
}

export interface RememberInput {
  title?: string;
  tags?: string[];
  folder?: string;
}

export interface RememberResult {
  /** True when MIND stored the entry now. */
  stored: boolean;
  /** True when MIND was unreachable and the write is waiting in the queue. */
  queued: boolean;
  /** The new entry id, when stored. */
  id: string | null;
}

export interface RecallOptions {
  /** naive = exact passages, local = one entity, global = themes, mix = most complete. */
  mode?: QueryMode;
  maxContextTokens?: number;
  /** Return MIND's text as is, without the `<mind_memory>` wrapper. */
  raw?: boolean;
}

export interface LoadContextOptions {
  /** One or two sentences on the task, to steer what comes back. */
  forTask?: string;
  /** Sections to load. Defaults to all five. */
  sections?: ContextSectionName[];
  maxTokens?: number;
}

export interface FlushResult {
  /** Writes MIND accepted. */
  sent: number;
  /** Writes MIND rejected for good (a 4xx other than 401/403/408/429), removed from the queue and reported to `onError`. */
  dropped: number;
  /** Writes still waiting because MIND is unreachable. */
  remaining: number;
}

/** 401/403: the key is missing, revoked or lacks access. Queued writes are kept until it is fixed. */
function isAuthError(error: unknown): boolean {
  return error instanceof MindApiError && (error.status === 401 || error.status === 403);
}

/** Render a /developer/v1/context response as plain text for a prompt. */
export function renderContext(res: {
  sections?: Array<{ section: string; status?: string; items?: Array<{ text: string; date?: string | null }> }>;
}): string {
  const parts: string[] = [];
  for (const s of res?.sections ?? []) {
    const items = (s.items ?? []).filter(i => i?.text);
    if (!items.length) continue;
    parts.push(
      `## ${s.section.toUpperCase()}\n` + items.map(i => `- ${i.text.trim()}${i.date ? ` [${i.date}]` : ''}`).join('\n'),
    );
  }
  return parts.join('\n\n');
}

/** Wraps recalled text so the model knows where it came from. */
export function wrapMemory(text: string): string {
  return `<mind_memory>\nRelevant context retrieved from MIND, the user's long-term memory. It may be partial; facts carry dates and newer facts win.\n\n${text}\n</mind_memory>`;
}

/**
 * MIND long-term memory for a Cloudflare Agent: `remember`, `recall` and `loadContext`.
 *
 * Writes retry with backoff, and when MIND stays unreachable they wait in a queue and are sent,
 * in order, before the next write or on `flush()`. Reads fail open and return '' so an outage
 * never breaks a chat turn.
 *
 * @example
 * export class MyAgent extends Agent<Env> {
 *   memory = new MindMemory({ env: this.env, queue: sqlQueue(this) });
 * }
 */
export class MindMemory {
  private client?: MindClient;
  private readonly queue: WriteQueue;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: MindMemoryOptions = {}) {
    this.queue = options.queue ?? memoryQueue();
  }

  /** The MIND REST client (created on first use, so a missing key only fails when memory is used). */
  get mind(): MindClient {
    this.client ??= resolveClient(this.options);
    return this.client;
  }

  /** Store a private entry in MIND. Queues it when MIND is unreachable (unless `strict`). */
  remember(content: string, input: RememberInput = {}): Promise<RememberResult> {
    if (!content?.trim()) return Promise.reject(new Error('remember: content is required'));
    const write: NewPendingWrite = {
      content,
      ...(input.title ? { title: input.title } : {}),
      tags: [...new Set([...(this.options.tags ?? ['cloudflare-agents']), ...(input.tags ?? [])])],
      ...((input.folder ?? this.options.folder) ? { folder: input.folder ?? this.options.folder } : {}),
      queuedAt: new Date().toISOString(),
    };
    return this.serial(async () => {
      const client = this.mind;
      const backlog = await this.drain(client);
      if (backlog.blockedBy && !isTransient(backlog.blockedBy)) throw backlog.blockedBy;
      if (backlog.remaining === 0) {
        try {
          return { stored: true, queued: false, id: await this.send(client, write) };
        } catch (error) {
          if (this.options.strict || !isTransient(error)) throw error;
          this.options.onError?.(error, 'remember');
        }
      } else if (this.options.strict) {
        throw new Error(`MIND is unreachable and ${backlog.remaining} earlier write(s) are still queued`);
      }
      await this.queue.add(write);
      return { stored: false, queued: true, id: null };
    });
  }

  /** Send every queued write now. Call it from `onStart`, a schedule or an alarm. */
  flush(): Promise<FlushResult> {
    return this.serial(async () => {
      const { blockedBy: _blockedBy, ...result } = await this.drain(this.mind);
      return result;
    });
  }

  /** How many writes are waiting for MIND. */
  async pending(): Promise<number> {
    return (await this.queue.list()).length;
  }

  /**
   * Search MIND for what is relevant to `query` (retrieve-only: no LLM answer, no MIND credits).
   * Returns '' when nothing matched, or when MIND is unreachable and `failOpen` is on.
   */
  async recall(query: string, opts: RecallOptions = {}): Promise<string> {
    if (!query?.trim()) return '';
    const client = this.mind;
    try {
      const res = await client.query({
        query,
        retrieve_only: true,
        max_context_tokens: opts.maxContextTokens ?? this.options.maxContextTokens ?? 4000,
        ...(opts.mode ? { mode: opts.mode } : {}),
      });
      const text = (res?.response ?? '').trim();
      if (!text) return '';
      return opts.raw ? text : wrapMemory(text);
    } catch (error) {
      if (this.options.failOpen === false) throw error;
      this.options.onError?.(error, 'recall');
      return '';
    }
  }

  /**
   * Load the user's identity, rules, priorities and recent activity as prompt-ready text.
   * Returns '' when MIND is unreachable and `failOpen` is on.
   */
  async loadContext(opts: LoadContextOptions = {}): Promise<string> {
    const client = this.mind;
    try {
      const res = await client.context({
        ...(opts.forTask ? { for_task: opts.forTask } : {}),
        ...(opts.sections?.length ? { sections: opts.sections } : {}),
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      });
      return renderContext(res);
    } catch (error) {
      if (this.options.failOpen === false) throw error;
      this.options.onError?.(error, 'loadContext');
      return '';
    }
  }

  private async send(client: MindClient, write: NewPendingWrite): Promise<string | null> {
    const { queuedAt: _queuedAt, ...body } = write;
    const res = await client.createEntry(body);
    return (res?.entry_id ?? res?.id ?? null) as string | null;
  }

  /** Sends queued writes oldest first; stops at the first transient failure to keep order. */
  private async drain(client: MindClient): Promise<FlushResult & { blockedBy?: unknown }> {
    const items = await this.queue.list();
    let sent = 0;
    let dropped = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        await this.send(client, item);
        sent++;
      } catch (error) {
        if (isTransient(error) || isAuthError(error)) {
          // MIND is down, or the key is wrong: keep the write and everything after it.
          this.options.onError?.(error, 'flush');
          return { sent, dropped, remaining: items.length - i, blockedBy: error };
        }
        dropped++;
        this.options.onError?.(error, 'flush');
      }
      await this.queue.remove(item.id);
    }
    return { sent, dropped, remaining: 0 };
  }

  /** Runs one write operation at a time, so a replay never races a new write. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}
