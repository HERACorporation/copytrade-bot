import type { Kv } from '../db.ts';
import { Budget } from '../http.ts';
import type { Env } from '../types.ts';
import { errMsg } from '../util.ts';
import { packMessages, sendMessage, telegramConfigured } from './api.ts';

const RETRY_KEY = 'outbox:retry';
const MAX_RETRY_ITEMS = 30;

/**
 * Notifications are queued during a run and sent once at the end, packed into as few Telegram
 * messages as possible (every message costs one subrequest). A message that could not be delivered
 * is kept in the kv table and tried again on the next run.
 */
export class Outbox {
  private readonly items: string[] = [];

  push(text: string): void {
    this.items.push(text);
  }

  get length(): number {
    return this.items.length;
  }

  async flush(env: Env, kv: Kv, budget: Budget): Promise<string | null> {
    let retry: string[] = [];
    try {
      const parsed: unknown = JSON.parse(kv.get(RETRY_KEY) ?? '[]');
      if (Array.isArray(parsed)) retry = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      retry = [];
    }
    const pending = [...retry, ...this.items];
    this.items.length = 0;
    if (pending.length === 0) return null;
    // The retry list is only deleted when this run saw one: a run that overlaps with another one must
    // not erase messages the other run has just put there.
    const hadRetry = kv.get(RETRY_KEY) !== undefined;
    if (!telegramConfigured(env)) {
      if (hadRetry) kv.del(RETRY_KEY);
      return 'Telegram is not configured: messages dropped';
    }
    const packed = packMessages(pending);
    for (let i = 0; i < packed.length; i++) {
      try {
        await sendMessage(env, budget, packed[i]!);
      } catch (error) {
        // keep what was not delivered (newest first is not needed: order is preserved)
        kv.set(RETRY_KEY, JSON.stringify(packed.slice(i).slice(-MAX_RETRY_ITEMS)));
        return `Telegram send failed: ${errMsg(error)}`;
      }
    }
    if (hadRetry) kv.del(RETRY_KEY);
    return null;
  }
}
