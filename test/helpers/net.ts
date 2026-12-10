import { timing } from '../../src/util.ts';

export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

export type Reply = ((call: Call) => unknown | Promise<unknown>) | Response | Record<string, unknown> | unknown[];

interface Route {
  match: (url: string) => boolean;
  reply: Reply;
}

/** Replaces fetch: every external API of the bot is answered from the tests, nothing leaves the machine. */
export class MockNet {
  calls: Call[] = [];
  unmatched: string[] = [];
  private routes: Route[] = [];
  private original: typeof fetch | null = null;
  private originalSleep: typeof timing.sleep | null = null;

  /** The route registered last wins, so a test can override a default. */
  on(match: string | RegExp, reply: Reply): this {
    const test = typeof match === 'string' ? (u: string) => u.includes(match) : (u: string) => match.test(u);
    this.routes.push({ match: test, reply });
    return this;
  }

  count(match: string | RegExp): number {
    const test = typeof match === 'string' ? (u: string) => u.includes(match) : (u: string) => match.test(u);
    return this.calls.filter((c) => test(c.url)).length;
  }

  callsTo(match: string | RegExp): Call[] {
    const test = typeof match === 'string' ? (u: string) => u.includes(match) : (u: string) => match.test(u);
    return this.calls.filter((c) => test(c.url));
  }

  install(): void {
    this.original = globalThis.fetch;
    this.originalSleep = timing.sleep;
    timing.sleep = async () => {};
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const url = String(input?.url ?? input);
      let body: any = init.body ?? null;
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body);
        } catch {
          /* keep the text */
        }
      }
      const call: Call = { url, method: init.method ?? 'GET', headers: init.headers ?? {}, body };
      this.calls.push(call);
      for (let i = this.routes.length - 1; i >= 0; i--) {
        const route = this.routes[i]!;
        if (!route.match(url)) continue;
        const value = typeof route.reply === 'function' ? await (route.reply as (c: Call) => unknown)(call) : route.reply;
        if (value instanceof Response) return value.clone();
        return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      this.unmatched.push(url);
      return new Response('no route', { status: 599 });
    }) as typeof fetch;
  }

  restore(): void {
    if (this.original) globalThis.fetch = this.original;
    if (this.originalSleep) timing.sleep = this.originalSleep;
  }
}

export const status = (code: number, body: unknown = {}): Response => new Response(JSON.stringify(body), { status: code });

/** A JSON-RPC node: each method is a function of its params. Handles single and batch requests. */
export function jsonRpc(handlers: Record<string, (params: any[]) => unknown>): (call: Call) => unknown {
  return (call) => {
    const run = (req: any): unknown => {
      const handler = handlers[req.method];
      if (!handler) return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } };
      try {
        return { jsonrpc: '2.0', id: req.id, result: handler(req.params ?? []) };
      } catch (error) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: (error as Error).message } };
      }
    };
    return Array.isArray(call.body) ? call.body.map(run) : run(call.body);
  };
}
