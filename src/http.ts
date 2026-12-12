import { timing } from './util.ts';

// Workers free plan: 50 external requests per invocation (paid: 10,000). Everything goes through a Budget.
export class Budget {
  used = 0;
  readonly limit: number;
  /**
   * Hosts that answered "429 too many requests", with the time (ms) until which they are left alone.
   * runJob loads them from the kv table and stores new ones there, so the pause survives between runs.
   */
  readonly cooldowns = new Map<string, number>();
  /** Length (ms) of the last pause of a host: the next pause is twice as long while the host keeps answering 429. */
  readonly pauseLengths = new Map<string, number>();
  onCooldown: ((host: string, until: number, ms: number) => void) | null = null;
  onRecovered: ((host: string) => void) | null = null;
  /** false = ignore the pauses (the /selftest command really probes every service) */
  respectCooldowns = true;
  clock: () => number = Date.now;

  constructor(limit: number) {
    this.limit = limit;
  }
  get remaining(): number {
    return this.limit - this.used;
  }
  take(): void {
    if (this.used >= this.limit) throw new BudgetExceeded('request');
    this.used += 1;
  }
  /** Time until which the host is paused, or 0 when it may be called. */
  coolingUntil(host: string): number {
    const until = this.cooldowns.get(host) ?? 0;
    return until > this.clock() ? until : 0;
  }
  cool(host: string, until: number, ms = 0): void {
    this.cooldowns.set(host, until);
    if (ms > 0) this.pauseLengths.set(host, ms);
    this.onCooldown?.(host, until, ms);
  }
  /** The host answered normally again: forget its pause and its streak. */
  recovered(host: string): void {
    if (!this.cooldowns.has(host) && !this.pauseLengths.has(host)) return;
    this.cooldowns.delete(host);
    this.pauseLengths.delete(host);
    this.onRecovered?.(host);
  }
}

export class BudgetExceeded extends Error {
  constructor(what = 'request') {
    super(`${what} budget for this run is used up`);
    this.name = 'BudgetExceeded';
  }
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, host: string) {
    // Only the host is reported: paths can contain API keys (Telegram, NodeReal).
    super(`HTTP ${status} from ${host}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** The host refused the request because of its rate limit (HTTP 429), or is paused after such an answer. */
export class RateLimited extends HttpError {
  readonly host: string;
  readonly until: number;
  /** true = the request was not even sent because the host is still paused */
  readonly skipped: boolean;
  constructor(host: string, until: number, skipped: boolean, now: number) {
    super(429, host);
    this.name = 'RateLimited';
    this.host = host;
    this.until = until;
    this.skipped = skipped;
    const minutes = Math.max(1, Math.round((until - now) / 60_000));
    this.message = skipped ? `${host} is rate limited, resting ${minutes} more min` : `HTTP 429 from ${host} (rate limited, resting ${minutes} min)`;
  }
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  /** true = after a 429 the host is paused for a while and later calls fail at once (market, security and wallet APIs) */
  cooldown?: boolean;
  /** 'text' returns the raw body (used for answers that may be a server-sent-events stream) */
  as?: 'json' | 'text';
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown host';
  }
}

// Workers send no User-Agent of their own and several free APIs treat that as a bot.
export const USER_AGENT = 'Mozilla/5.0 (compatible; bsc-copytrade-bot/1.0)';
const DEFAULT_COOLDOWN_MS = 120_000;
const MIN_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 30 * 60_000;
/** A new 429 within this time after a pause ended counts as the same streak, so the pause doubles. */
export const COOLDOWN_STREAK_MS = 15 * 60_000;
const MAX_INLINE_WAIT_MS = 2_500;

/** Retry-After as milliseconds (the header holds seconds or a date). */
export function parseRetryAfter(value: string | null | undefined, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export async function fetchJson<T = any>(budget: Budget, url: string, options: FetchOptions = {}): Promise<T> {
  const { method = 'GET', headers = {}, body, timeoutMs = 10_000, retries = 1, cooldown = false, as = 'json' } = options;
  const host = hostOf(url);
  if (cooldown && budget.respectCooldowns) {
    const until = budget.coolingUntil(host);
    if (until > 0) throw new RateLimited(host, until, true, budget.clock());
  }
  let lastError: unknown;
  let limited = false;
  let retryAfterMs: number | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    budget.take();
    try {
      const response = await fetch(url, {
        method,
        headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        if (cooldown) budget.recovered(host);
        return (as === 'text' ? await response.text() : await response.json()) as T;
      }
      lastError = new HttpError(response.status, host);
      if (response.status === 429) {
        limited = true;
        retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), budget.clock());
        // A shared-IP limit lasts about a minute: retrying right away only burns requests. Wait only for a short, announced pause.
        if (retryAfterMs === null || retryAfterMs > MAX_INLINE_WAIT_MS) break;
      } else {
        limited = false;
        if (response.status < 500) break;
      }
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      limited = false;
      lastError = new Error(`request to ${host} failed`);
    }
    if (attempt < retries && budget.remaining > 0) {
      await timing.sleep(limited && retryAfterMs !== null ? Math.min(retryAfterMs, MAX_INLINE_WAIT_MS) : 800 * (attempt + 1));
    }
  }
  if (limited) {
    const now = budget.clock();
    let ms = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, retryAfterMs ?? DEFAULT_COOLDOWN_MS));
    const last = budget.pauseLengths.get(host);
    const lastEnd = budget.cooldowns.get(host);
    if (retryAfterMs === null && last !== undefined && lastEnd !== undefined && now - lastEnd < COOLDOWN_STREAK_MS) ms = Math.min(MAX_COOLDOWN_MS, last * 2);
    const until = now + ms;
    if (cooldown) budget.cool(host, until, ms);
    throw new RateLimited(host, until, false, now);
  }
  throw lastError;
}
