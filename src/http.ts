import { timing } from './util.ts';

// Workers free plan: 50 external requests per invocation (paid: 10,000). Everything goes through a Budget.
export class Budget {
  used = 0;
  readonly limit: number;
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

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown host';
  }
}

export async function fetchJson<T = any>(budget: Budget, url: string, options: FetchOptions = {}): Promise<T> {
  const { method = 'GET', headers = {}, body, timeoutMs = 10_000, retries = 1 } = options;
  const host = hostOf(url);
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    budget.take();
    try {
      const response = await fetch(url, {
        method,
        headers: { accept: 'application/json', ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return (await response.json()) as T;
      lastError = new HttpError(response.status, host);
      if (response.status !== 429 && response.status < 500) break;
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      lastError = new Error(`request to ${host} failed`);
    }
    if (attempt < retries && budget.remaining > 0) await timing.sleep(800 * (attempt + 1));
  }
  throw lastError;
}
