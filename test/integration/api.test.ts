import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../../src/auth/tokens.js';
import { DEFAULT_INSTRUMENTS } from '../../src/config/instruments.js';
import { Exchange } from '../../src/exchange/exchange.js';
import { MemoryJournal } from '../../src/journal/journal.js';
import { MarketDataHub } from '../../src/marketdata/hub.js';
import { Sequencer } from '../../src/sequencer/sequencer.js';
import { buildApp } from '../../src/server/app.js';

const ADMIN = 'test-admin-token';

async function setup() {
  const exchange = new Exchange(DEFAULT_INSTRUMENTS);
  const journal = new MemoryJournal();
  const hub = new MarketDataHub(exchange);
  const sequencer = new Sequencer(exchange, journal, { onEvents: (e) => hub.publish(e) });
  const app = await buildApp({
    exchange,
    sequencer,
    hub,
    tokens: new TokenService('test-secret-test-secret'),
    adminToken: ADMIN,
    allowDevEndpoints: true,
  });
  return { app, exchange, journal, sequencer };
}

async function devAccount(app: FastifyInstance, name: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/dev/accounts', payload: { name } });
  expect(res.statusCode).toBe(201);
  const body = res.json() as { accountId: string; token: string };
  return { ...body, auth: { authorization: `Bearer ${body.token}` } };
}

describe('HTTP API', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    ctx = await setup();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  it('serves health, instruments with asset scales, and an empty book', async () => {
    const { app } = ctx;
    expect((await app.inject('/health')).json()).toMatchObject({ status: 'ok', seq: 0 });
    const inst = (await app.inject('/v1/instruments')).json();
    expect(inst.assetScales).toEqual({ BTC: 4, ETH: 4, USD: 6 });
    expect((await app.inject('/v1/book/BTC-USD')).json()).toMatchObject({ bids: [], asks: [] });
    expect((await app.inject('/v1/book/NOPE')).statusCode).toBe(404);
  });

  it('runs a full trade lifecycle: rest, match, fills, balances, trade tape', async () => {
    const { app } = ctx;
    const maker = await devAccount(app, 'maker');
    const taker = await devAccount(app, 'taker');

    const ask = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: maker.auth,
      payload: { symbol: 'BTC-USD', side: 'sell', price: 9_500_000, qty: 5_000, clientOrderId: 'ask-1' },
    });
    expect(ask.statusCode).toBe(201);
    expect(ask.json().order).toMatchObject({ status: 'open', remaining: 5_000, clientOrderId: 'ask-1' });

    const buy = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: taker.auth,
      payload: { symbol: 'BTC-USD', side: 'buy', kind: 'market', qty: 2_000 },
    });
    expect(buy.statusCode).toBe(201);
    const b = buy.json();
    expect(b.order).toMatchObject({ status: 'filled', filled: 2_000, tif: 'IOC' });
    // notional = 9_500_000 * 2_000 = 1.9e10 units ($19,000); taker fee 5 bps
    expect(b.fills).toEqual([{ tradeId: 1, price: 9_500_000, qty: 2_000, fee: 9_500_000 }]);

    const bal = (await app.inject({ url: '/v1/balances', headers: taker.auth })).json();
    expect(bal.balances.BTC.available).toBe(1_000_000 + 2_000);
    expect(bal.balances.USD.available).toBe(1_000_000_000_000 - 19_000_000_000 - 9_500_000);

    const tape = (await app.inject('/v1/trades/BTC-USD')).json();
    expect(tape.trades[0]).toMatchObject({ price: 9_500_000, qty: 2_000, aggressor: 'buy' });

    const open = (await app.inject({ url: '/v1/orders', headers: maker.auth })).json();
    expect(open.orders).toHaveLength(1);
    expect(open.orders[0]).toMatchObject({ remaining: 3_000, filled: 2_000 });
  });

  it('amends and cancels orders, hiding other accounts’ orders', async () => {
    const { app } = ctx;
    const a = await devAccount(app, 'alice');
    const b = await devAccount(app, 'bob');
    const placed = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'ETH-USD', side: 'buy', price: 330_000, qty: 1_000 },
    });
    const id = placed.json().order.orderId as number;

    expect(
      (await app.inject({ method: 'DELETE', url: `/v1/orders/${id}`, headers: b.auth })).statusCode,
    ).toBe(404);
    expect((await app.inject({ url: `/v1/orders/${id}`, headers: b.auth })).statusCode).toBe(404);

    const amended = await app.inject({
      method: 'PATCH',
      url: `/v1/orders/${id}`,
      headers: a.auth,
      payload: { qty: 400 },
    });
    expect(amended.statusCode).toBe(200);
    expect(amended.json().order).toMatchObject({ qty: 400, remaining: 400 });

    const cancel = await app.inject({ method: 'DELETE', url: `/v1/orders/${id}`, headers: a.auth });
    expect(cancel.json()).toMatchObject({ cancelled: id });
    expect(
      (await app.inject({ method: 'DELETE', url: `/v1/orders/${id}`, headers: a.auth })).statusCode,
    ).toBe(404);
  });

  it('validates input and authentication', async () => {
    const { app } = ctx;
    const a = await devAccount(app, 'val');
    const noAuth = await app.inject({ method: 'POST', url: '/v1/orders', payload: {} });
    expect(noAuth.statusCode).toBe(401);
    const forged = await app.inject({
      method: 'GET',
      url: '/v1/balances',
      headers: { authorization: `Bearer ${a.accountId}.not-a-valid-signature` },
    });
    expect(forged.statusCode).toBe(401);

    const cases: Array<[object, string]> = [
      [{ symbol: 'BTC-USD', side: 'buy', qty: 1 }, 'price'],
      [{ symbol: 'BTC-USD', side: 'buy', kind: 'market', price: 5, qty: 1 }, 'price'],
      [{ symbol: 'BTC-USD', side: 'buy', price: 1.5, qty: 1 }, 'price'],
      [{ symbol: 'BTC-USD', side: 'up', price: 1, qty: 1 }, 'side'],
      [{ symbol: 'BTC-USD', side: 'buy', price: 1, qty: 1, postOnly: true, tif: 'IOC' }, 'postOnly'],
      [{ symbol: 'BTC-USD', side: 'buy', price: 1, qty: 1, extra: true }, ''],
    ];
    for (const [payload, path] of cases) {
      const res = await app.inject({ method: 'POST', url: '/v1/orders', headers: a.auth, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error).toBe('validation_error');
      if (path) expect(res.json().issues.map((i: { path: string }) => i.path)).toContain(path);
    }
  });

  it('maps engine rejections to HTTP errors', async () => {
    const { app } = ctx;
    const a = await devAccount(app, 'rej');
    const band = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'BTC-USD', side: 'buy', price: 20_000_000, qty: 1 },
    });
    expect(band.statusCode).toBe(422);
    expect(band.json().error).toBe('price_band');
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'DOGE-USD', side: 'buy', price: 1, qty: 1 },
    });
    expect(unknown.statusCode).toBe(404);
    const notional = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'BTC-USD', side: 'sell', price: 9_500_000, qty: 1_000_000 }, // $9.5M > $5M cap
    });
    expect(notional.json().error).toBe('max_notional');
    // the account holds exactly 100 BTC: two 50 BTC asks reserve all of it
    for (let i = 0; i < 2; i++) {
      const half = await app.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: a.auth,
        payload: { symbol: 'BTC-USD', side: 'sell', price: 9_500_000, qty: 500_000 },
      });
      expect(half.statusCode).toBe(201);
    }
    const more = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'BTC-USD', side: 'sell', price: 9_500_000, qty: 1 },
    });
    expect(more.statusCode).toBe(422);
    expect(more.json().error).toBe('insufficient_funds');
  });

  it('protects admin endpoints and exposes halt, deposits and state verification', async () => {
    const { app } = ctx;
    const adminAuth = { authorization: `Bearer ${ADMIN}` };
    expect((await app.inject({ method: 'POST', url: '/v1/admin/instruments/BTC-USD/halt' })).statusCode).toBe(
      401,
    );
    const halt = await app.inject({
      method: 'POST',
      url: '/v1/admin/instruments/BTC-USD/halt',
      headers: adminAuth,
    });
    expect(halt.json()).toMatchObject({ halted: true });
    const a = await devAccount(app, 'adm');
    const rej = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'BTC-USD', side: 'buy', price: 9_500_000, qty: 1 },
    });
    expect(rej.json().error).toBe('instrument_halted');

    const dep = await app.inject({
      method: 'POST',
      url: '/v1/admin/deposits',
      headers: adminAuth,
      payload: { accountId: 'fund-me', asset: 'USD', amount: 123 },
    });
    expect(dep.json().balance).toEqual({ available: 123, held: 0 });
    const wd = await app.inject({
      method: 'POST',
      url: '/v1/admin/withdraws',
      headers: adminAuth,
      payload: { accountId: 'fund-me', asset: 'USD', amount: 124 },
    });
    expect(wd.statusCode).toBe(422);

    const verify = (await app.inject({ url: '/v1/admin/verify', headers: adminAuth })).json();
    expect(verify.invariants).toBe('ok');
    expect(verify.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verify.seq).toBe(ctx.exchange.sequence);
  });

  it('journals every accepted request so the state can be rebuilt exactly', async () => {
    const { app, journal, exchange } = ctx;
    const a = await devAccount(app, 'jr');
    const b = await devAccount(app, 'jr');
    await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: a.auth,
      payload: { symbol: 'ETH-USD', side: 'sell', price: 340_000, qty: 500 },
    });
    await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: b.auth,
      payload: { symbol: 'ETH-USD', side: 'buy', price: 341_000, qty: 800 },
    });
    const rebuilt = new Exchange(DEFAULT_INSTRUMENTS);
    for (const sc of journal.commands) rebuilt.apply(sc);
    expect(rebuilt.stateHash()).toBe(exchange.stateHash());
  });
});
