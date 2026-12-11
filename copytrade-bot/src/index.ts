import { runCycle, runMonitor } from './core/jobs.ts';
import { setCommands, setWebhook } from './telegram/api.ts';
import { COMMAND_MENU, handleUpdate, type TelegramUpdate } from './telegram/commands.ts';
import { Budget } from './http.ts';
import type { Env } from './types.ts';
import { errMsg } from './util.ts';

// Keep these two in sync with [triggers] crons in wrangler.toml.
export const MONITOR_CRON = '* * * * *';
export const CYCLE_CRON = '*/10 * * * *';

interface ScheduledEventLike {
  cron: string;
  scheduledTime: number;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/** Constant-time string comparison (the webhook secret must not leak through timing). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const text = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export async function handleRequest(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
  const url = new URL(request.url);
  const secret = env.TELEGRAM_WEBHOOK_SECRET ?? '';

  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) return text('ok');

  // Telegram -> bot. Three checks: secret in the path, secret header set by Telegram, and (inside handleUpdate) the chat id.
  if (request.method === 'POST' && url.pathname.startsWith('/telegram/')) {
    const pathSecret = url.pathname.slice('/telegram/'.length);
    const header = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
    if (!secret || !safeEqual(pathSecret, secret) || !safeEqual(header, secret)) return text('forbidden', 403);
    let update: TelegramUpdate;
    try {
      update = (await request.json()) as TelegramUpdate;
    } catch {
      return text('bad request', 400);
    }
    ctx.waitUntil(handleUpdate(env, update).catch((error) => console.log(`command failed: ${errMsg(error)}`)));
    return text('ok');
  }

  // One-time registration of the Telegram webhook: open  https://<worker-url>/setup/<TELEGRAM_WEBHOOK_SECRET>  once.
  if (request.method === 'GET' && url.pathname.startsWith('/setup/')) {
    if (!secret || !safeEqual(url.pathname.slice('/setup/'.length), secret)) return text('forbidden', 403);
    try {
      const budget = new Budget(5);
      await setWebhook(env, budget, `${url.origin}/telegram/${secret}`, secret);
      await setCommands(env, budget, COMMAND_MENU);
      return text(`webhook registered: ${url.origin}/telegram/<secret>\nsend /start to the bot`);
    } catch (error) {
      return text(`setup failed: ${errMsg(error)}`, 500);
    }
  }
  return text('not found', 404);
}

export default {
  async scheduled(event: ScheduledEventLike, env: Env, ctx: ExecutionContextLike): Promise<void> {
    const now = Date.now();
    const run = event.cron === CYCLE_CRON ? runCycle(env, now) : runMonitor(env, now);
    // runJob handles the errors of the work itself; this only catches a failure before it starts (database down).
    const job = run.then(
      () => undefined,
      (error) => console.log(`scheduled run failed: ${errMsg(error)}`),
    );
    ctx.waitUntil(job);
    await job;
  },
  fetch: handleRequest,
};
