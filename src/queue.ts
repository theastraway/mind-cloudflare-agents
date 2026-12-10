/**
 * Where MindMemory keeps writes that could not reach MIND, so they can be replayed later.
 * The in-memory queue lives as long as the isolate. `sqlQueue(agent)` keeps them in the
 * Agent's own SQLite storage, so they survive hibernation, eviction and deploys.
 */

export interface PendingWrite {
  /** Monotonic id, used to keep order and to delete the row once it is sent. */
  id: number;
  content: string;
  title?: string;
  tags?: string[];
  folder?: string;
  /** When the write was first attempted (ISO 8601). */
  queuedAt: string;
}

export type NewPendingWrite = Omit<PendingWrite, 'id'>;

export interface WriteQueue {
  add(write: NewPendingWrite): void | Promise<void>;
  /** Pending writes, oldest first. */
  list(): PendingWrite[] | Promise<PendingWrite[]>;
  remove(id: number): void | Promise<void>;
}

/** Keeps pending writes in memory (lost when the isolate is evicted). */
export function memoryQueue(): WriteQueue {
  const items: PendingWrite[] = [];
  let next = 1;
  return {
    add(write) {
      items.push({ ...write, id: next++ });
    },
    list() {
      return items.slice();
    },
    remove(id) {
      const i = items.findIndex(w => w.id === id);
      if (i >= 0) items.splice(i, 1);
    },
  };
}

/**
 * The part of a Cloudflare `Agent` (or any SQLite-backed Durable Object wrapper) this package uses:
 * the `this.sql` tagged template. It is synchronous and returns rows.
 */
export interface SqlCapable {
  sql<T = Record<string, string | number | boolean | null>>(
    strings: TemplateStringsArray,
    ...values: (string | number | boolean | null)[]
  ): T[];
}

interface Row {
  id: number;
  payload: string;
}

/**
 * Keeps pending writes in the Agent's SQLite storage (table `mind_pending_writes`), so a write made
 * while MIND is unreachable is replayed after the Durable Object hibernates or restarts.
 *
 * @example
 * this.memory = new MindMemory({ env: this.env, queue: sqlQueue(this) });
 */
export function sqlQueue(agent: SqlCapable): WriteQueue {
  let ready = false;
  const init = () => {
    if (ready) return;
    agent.sql`CREATE TABLE IF NOT EXISTS mind_pending_writes (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL)`;
    ready = true;
  };
  return {
    add(write) {
      init();
      agent.sql`INSERT INTO mind_pending_writes (payload) VALUES (${JSON.stringify(write)})`;
    },
    list() {
      init();
      const rows = agent.sql<Row>`SELECT id, payload FROM mind_pending_writes ORDER BY id`;
      const out: PendingWrite[] = [];
      for (const r of rows) {
        try {
          out.push({ ...(JSON.parse(r.payload) as NewPendingWrite), id: Number(r.id) });
        } catch {
          // A corrupt row can never be sent; drop it rather than block the queue forever.
          agent.sql`DELETE FROM mind_pending_writes WHERE id = ${Number(r.id)}`;
        }
      }
      return out;
    },
    remove(id) {
      init();
      agent.sql`DELETE FROM mind_pending_writes WHERE id = ${id}`;
    },
  };
}
