import { BudgetExceeded } from './http.ts';
import type { D1Like, D1Result, D1Stmt } from './types.ts';
import { DAY_MS } from './util.ts';

export async function all<T>(db: D1Like, sql: string, ...params: unknown[]): Promise<T[]> {
  const result = await db.prepare(sql).bind(...params).all<T>();
  return result.results;
}

export async function one<T>(db: D1Like, sql: string, ...params: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...params).first<T>();
}

export async function exec(db: D1Like, sql: string, ...params: unknown[]): Promise<number> {
  const result = await db.prepare(sql).bind(...params).run();
  return result.meta.changes ?? 0;
}

export function stmt(db: D1Like, sql: string, ...params: unknown[]): D1Stmt {
  return db.prepare(sql).bind(...params);
}

export function placeholders(count: number): string {
  return new Array(count).fill('?').join(',');
}

// D1 on the Workers free plan allows 50 queries per invocation, and db.batch() counts as ONE.
// CountingDb enforces a limit so a run stops cleanly instead of failing half way.
class CountedStmt implements D1Stmt {
  readonly raw: D1Stmt;
  private readonly owner: CountingDb;
  constructor(raw: D1Stmt, owner: CountingDb) {
    this.raw = raw;
    this.owner = owner;
  }
  bind(...values: unknown[]): D1Stmt {
    return new CountedStmt(this.raw.bind(...values), this.owner);
  }
  first<T = Record<string, unknown>>(): Promise<T | null> {
    this.owner.tick();
    return this.raw.first<T>();
  }
  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    this.owner.tick();
    return this.raw.all<T>();
  }
  run(): Promise<D1Result> {
    this.owner.tick();
    return this.raw.run();
  }
}

export class CountingDb implements D1Like {
  private readonly inner: D1Like;
  limit: number;
  used = 0;
  constructor(inner: D1Like, limit: number) {
    this.inner = inner;
    this.limit = limit;
  }
  tick(): void {
    if (this.used >= this.limit) throw new BudgetExceeded('database query');
    this.used += 1;
  }
  /** Lets the final commit use the queries that were held back. */
  allow(extra: number): void {
    this.limit += extra;
  }
  get remaining(): number {
    return this.limit - this.used;
  }
  prepare(sql: string): D1Stmt {
    return new CountedStmt(this.inner.prepare(sql), this);
  }
  batch(statements: D1Stmt[]): Promise<D1Result[]> {
    this.tick();
    return this.inner.batch(statements.map((s) => (s instanceof CountedStmt ? s.raw : s)));
  }
}

/**
 * The whole kv table is read once per run and written back in one batch at the end.
 * Keep it small: counters are per UTC day and old days are pruned.
 */
export class Kv {
  private readonly data: Map<string, string>;
  private readonly dirty = new Set<string>();
  private readonly removed = new Set<string>();
  /**
   * Counters changed with incr(): only the change is written, as an addition done inside the database.
   * Two runs that overlap in time (the every-minute monitor and a Telegram command, say) therefore
   * cannot overwrite each other's increments, which matters for the daily money limits.
   */
  private readonly deltas = new Map<string, number>();

  constructor(rows: Map<string, string> = new Map()) {
    this.data = rows;
  }

  static async load(db: D1Like): Promise<Kv> {
    const rows = await all<{ key: string; value: string }>(db, 'SELECT key, value FROM kv');
    return new Kv(new Map(rows.map((r) => [r.key, r.value])));
  }

  get(key: string): string | undefined {
    return this.data.get(key);
  }

  num(key: string, fallback = 0): number {
    const value = this.data.get(key);
    const n = value === undefined ? Number.NaN : Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  set(key: string, value: string): void {
    if (this.data.get(key) === value && !this.removed.has(key)) return; // unchanged: nothing to write
    this.data.set(key, value);
    this.dirty.add(key);
    this.deltas.delete(key); // an absolute value replaces a pending addition
    this.removed.delete(key);
  }

  incr(key: string, by = 1): number {
    const next = this.num(key) + by;
    if (by === 0) return next;
    if (this.dirty.has(key) || this.removed.has(key)) {
      this.set(key, String(next)); // already written as an absolute value in this run
    } else {
      this.data.set(key, String(next));
      this.deltas.set(key, (this.deltas.get(key) ?? 0) + by);
    }
    return next;
  }

  del(key: string): void {
    this.data.delete(key);
    this.dirty.delete(key);
    this.deltas.delete(key);
    this.removed.add(key);
  }

  keys(): string[] {
    return [...this.data.keys()];
  }

  /** Drops per-day counters (keys ending in :YYYY-MM-DD) older than keepDays. */
  pruneDays(now: number, keepDays = 3): void {
    const limit = new Date(now - keepDays * DAY_MS).toISOString().slice(0, 10);
    for (const key of this.keys()) {
      const m = /:(\d{4}-\d{2}-\d{2})$/.exec(key);
      if (m && m[1]! < limit) this.del(key);
    }
  }

  statements(db: D1Like, now: number): D1Stmt[] {
    const out: D1Stmt[] = [];
    for (const key of this.dirty) {
      out.push(
        stmt(
          db,
          `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          key,
          this.data.get(key) ?? '',
          now,
        ),
      );
    }
    for (const [key, by] of this.deltas) {
      out.push(
        stmt(
          db,
          `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(kv.value AS REAL) + ? AS TEXT), updated_at = excluded.updated_at`,
          key,
          String(by),
          now,
          by,
        ),
      );
    }
    for (const key of this.removed) out.push(stmt(db, 'DELETE FROM kv WHERE key = ?', key));
    return out;
  }

  async flush(db: D1Like, now: number): Promise<void> {
    const statements = this.statements(db, now);
    if (statements.length > 0) await db.batch(statements);
    this.dirty.clear();
    this.deltas.clear();
    this.removed.clear();
  }
}

/** Returns an owner id, or null when another run still holds the lock. */
export async function acquireLock(db: D1Like, name: string, ttlMs: number, now: number): Promise<string | null> {
  const owner = crypto.randomUUID();
  const row = await one<{ owner: string }>(
    db,
    `INSERT INTO locks (name, owner, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
     WHERE locks.expires_at < ?
     RETURNING owner`,
    name,
    owner,
    now + ttlMs,
    now,
  );
  return row?.owner === owner ? owner : null;
}

export async function releaseLock(db: D1Like, name: string, owner: string): Promise<void> {
  await exec(db, 'DELETE FROM locks WHERE name = ? AND owner = ?', name, owner);
}
