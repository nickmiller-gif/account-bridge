import { createServer, type Server } from 'node:http';

import { memoryWalletStore } from '@account-bridge/billing';
import { mountAccountBridgeGateway } from '@account-bridge/adapters/express';
import type { AccountBridge } from '@account-bridge/core';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import { mountAccountBridgeHostRoutes } from '../src/hostRoutes.js';
import { mountAccountBridgeOAuth } from '../src/mountOAuth.js';
import { memoryOAuthStateStore } from '../src/oauth.js';

const APP_ID = 'charges-test';
const START_BALANCE = 1_000_000;
const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** Host app whose model returns 40,000 characters, or fails halfway through a stream. */
async function walletHost(options: { failMidStream?: boolean; balance?: number } = {}) {
  const wallet = memoryWalletStore();
  const balance = options.balance ?? START_BALANCE;
  for (const user of ['alice', 'bob']) wallet.seed(user, APP_ID, balance);
  const client = {
    async complete() {
      return { content: 'ok', model: 'm', usage: { inputTokens: 1000, outputTokens: 1000 } };
    },
    async *stream() {
      yield 'x'.repeat(20_000);
      if (options.failMidStream) throw new Error('provider secret detail');
      yield 'x'.repeat(20_000);
    },
  };
  const shared = {
    resolveUser: (req: { headers: Record<string, string | string[] | undefined> }) =>
      String(req.headers['x-user'] ?? '') || null,
    createBridge: () =>
      ({ getDefaultProvider: async () => null, has: async () => false }) as unknown as AccountBridge,
    appId: APP_ID,
    fundingPolicy: { mode: 'wallet' as const, wallet: { enabled: true } },
    wallet,
    hostKeyPool: {
      has: () => true,
      resolveClient: async () => ({ providerId: 'openai' as const, client }),
    } as never,
  };
  const app = express();
  app.use(express.json());
  mountAccountBridgeGateway(app, shared);
  mountAccountBridgeHostRoutes({ app, ...shared });
  const url = await listen(app);
  return {
    post: (path: string, body: unknown, user = 'alice', key?: string) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user': user,
          ...(key ? { 'x-idempotency-key': key } : {}),
        },
        body: JSON.stringify(body),
      }),
    spent: async (user = 'alice') =>
      balance - (await wallet.getBalance(user, APP_ID)).balanceMicrocredits,
  };
}

const ROUTES = [
  ['/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }],
  ['/account-bridge/chat', { message: 'hi' }],
  ['/account-bridge/copilot/chat', { messages: [{ role: 'user', content: 'hi' }] }],
] as const;

describe.each(ROUTES)('wallet charges on %s', (path, body) => {
  it('charges every model call, even when the caller repeats an idempotency key', async () => {
    const host = await walletHost();
    await (await host.post(path, body, 'alice', 'same')).text();
    const once = await host.spent();
    await (await host.post(path, body, 'alice', 'same')).text();
    await (await host.post(path, body, 'bob', 'same')).text();
    expect(once).toBeGreaterThan(0);
    expect(await host.spent()).toBe(once * 2);
    expect(await host.spent('bob')).toBe(once);
  });

  it('charges requests that arrive in the same millisecond separately', async () => {
    const host = await walletHost();
    await Promise.all(Array.from({ length: 20 }, async () => (await host.post(path, body)).text()));
    expect(await host.spent()).toBe(20 * 200);
  });

  it('charges streamed output', async () => {
    const host = await walletHost();
    const text = await (await host.post(path, { ...body, stream: true })).text();
    expect(text).toContain('[DONE]');
    // 10,000 output tokens at 150 per 1,000, plus one rounded-up input unit.
    expect(await host.spent()).toBe(1501);
  });

  it('takes the rest of the balance when the answer costs more, then refuses', async () => {
    const host = await walletHost({ balance: 1000 });
    const first = await host.post(path, { ...body, stream: true });
    expect(await first.text()).toContain('[DONE]');
    expect(await host.spent()).toBe(1000);
    expect((await host.post(path, { ...body, stream: true })).status).toBe(402);
  });

  it('ends a stream the provider breaks, and charges for what was sent', async () => {
    const host = await walletHost({ failMidStream: true });
    const res = await host.post(path, { ...body, stream: true });
    const text = await res.text();
    expect(text).toContain('Stream interrupted');
    expect(text).not.toContain('provider secret detail');
    expect(text).not.toContain('[DONE]');
    expect(await host.spent()).toBe(751);
  });
});

describe('OAuth callback', () => {
  async function oauthHost() {
    const app = express();
    mountAccountBridgeOAuth({
      app,
      google: { clientId: 'id', clientSecret: 'secret', redirectUri: 'https://host.example/cb' },
      stateStore: memoryOAuthStateStore(),
      resolveUser: () => 'attacker',
      createBridge: () => {
        throw new Error('must not connect');
      },
      basePath: '/oauth',
    });
    const url = await listen(app);
    const start = await fetch(`${url}/oauth/google/start`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    return { url, state, setCookie: start.headers.get('set-cookie')! };
  }

  it('refuses a browser that did not start the sign-in', async () => {
    const { url, state } = await oauthHost();
    const res = await fetch(`${url}/oauth/google/callback?state=${state}&code=`);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('not started in this browser');
  });

  it('lets the browser that started it continue', async () => {
    const { url, state, setCookie } = await oauthHost();
    expect(setCookie).toMatch(/HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
    const res = await fetch(`${url}/oauth/google/callback?state=${state}&code=`, {
      headers: { cookie: `other=1; ${setCookie.split(';')[0]}` },
    });
    // Past the browser check: it now stops at the empty code.
    expect((await res.json()).error).toBe('Missing OAuth state or code');
  });
});
