import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { TokenService } from '../../src/auth/tokens.js';
import { DEFAULT_INSTRUMENTS } from '../../src/config/instruments.js';
import { Exchange } from '../../src/exchange/exchange.js';
import { MemoryJournal } from '../../src/journal/journal.js';
import { MarketDataHub, type StreamMessage } from '../../src/marketdata/hub.js';
import { L2Book } from '../../src/marketdata/l2-client.js';
import { Sequencer } from '../../src/sequencer/sequencer.js';
import { buildApp } from '../../src/server/app.js';
import { Simulator } from '../../src/sim/simulator.js';

const tokens = new TokenService('stream-secret-stream-secret');
let exchange: Exchange;
let sequencer: Sequencer;
let sim: Simulator;
let url: string;
let close: () => Promise<void>;

beforeAll(async () => {
  exchange = new Exchange(DEFAULT_INSTRUMENTS);
  const hub = new MarketDataHub(exchange);
  sequencer = new Sequencer(exchange, new MemoryJournal(), { onEvents: (e) => hub.publish(e) });
  const app = await buildApp({
    exchange,
    sequencer,
    hub,
    tokens,
    adminToken: 'admin-admin',
    allowDevEndpoints: true,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  close = () => app.close();
  sim = new Simulator(exchange, sequencer, { intervalMs: 1_000_000, seed: 7 });
  await sim.start(); // funds bots; we drive steps manually
  sim.stop();
});

afterAll(async () => {
  await close();
});

function connect(query: string) {
  const ws = new WebSocket(`${url}/v1/stream?${query}`);
  const messages: StreamMessage[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(String(raw)) as StreamMessage));
  return { ws, messages };
}

async function until(pred: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('WebSocket market data', () => {
  it('a client rebuilding the book from snapshot + deltas matches the server book exactly', async () => {
    // warm up so the client joins mid-stream
    for (let i = 0; i < 5; i++) await sim.step();
    const { ws, messages } = connect('symbols=BTC-USD,ETH-USD');
    await once(ws, 'open');
    await until(() => messages.filter((m) => m.type === 'l2_snapshot').length === 2);

    const books = { 'BTC-USD': new L2Book('BTC-USD'), 'ETH-USD': new L2Book('ETH-USD') };
    for (let i = 0; i < 60; i++) await sim.step();
    await sequencer.drain();
    // let the socket deliver everything already published
    await new Promise((r) => setTimeout(r, 200));

    for (const m of messages) {
      if (m.type === 'l2_snapshot' || m.type === 'l2_update') books[m.symbol as keyof typeof books].apply(m);
    }
    for (const [symbol, book] of Object.entries(books)) {
      expect(book.stale, `${symbol} saw a gap`).toBe(false);
      const server = exchange.book(symbol, 1000)!;
      expect(book.levels('buy')).toEqual(server.bids.map(({ price, qty }) => ({ price, qty })));
      expect(book.levels('sell')).toEqual(server.asks.map(({ price, qty }) => ({ price, qty })));
    }
    const updates = messages.filter(
      (m): m is Extract<StreamMessage, { type: 'l2_update' }> => m.type === 'l2_update',
    );
    expect(updates.length).toBeGreaterThan(10);
    expect(messages.some((m) => m.type === 'trades')).toBe(true);
    ws.close();
  });

  it('streams private order and balance events only to the owning account', async () => {
    const alice = connect(`symbols=ETH-USD&token=${tokens.issue('alice-ws')}`);
    const bob = connect(`symbols=ETH-USD&token=${tokens.issue('bob-ws')}`);
    await Promise.all([once(alice.ws, 'open'), once(bob.ws, 'open')]);
    await until(() => alice.messages.length > 0 && bob.messages.length > 0);
    await sequencer.submit({ type: 'deposit', accountId: 'alice-ws', asset: 'USD', amount: 10 ** 12 });
    await sequencer.submit({
      type: 'place',
      accountId: 'alice-ws',
      clientOrderId: 'ws-1',
      symbol: 'ETH-USD',
      side: 'buy',
      kind: 'limit',
      price: 330_000, // inside the +/-10% band, below the simulated bid so post-only rests
      qty: 100,
      tif: 'GTC',
      postOnly: true,
      stp: 'cancel_newest',
    });
    await until(() =>
      alice.messages.some((m) => m.type === 'account' && m.events.some((e) => e.type === 'order_accepted')),
    );
    expect(bob.messages.some((m) => m.type === 'account')).toBe(false);
    alice.ws.close();
    bob.ws.close();
  });

  it('rejects a forged token', async () => {
    const { ws } = connect('symbols=BTC-USD&token=alice.forged');
    const [code] = (await once(ws, 'close')) as [number];
    expect(code).toBe(1008);
  });

  it('flags a gap so the client knows to resubscribe', () => {
    const b = new L2Book('X');
    b.apply({ type: 'l2_snapshot', symbol: 'X', mdSeq: 5, seq: 1, bids: [], asks: [] });
    b.apply({
      type: 'l2_update',
      symbol: 'X',
      mdSeq: 6,
      seq: 2,
      changes: [{ side: 'buy', price: 1, qty: 1 }],
    });
    expect(b.stale).toBe(false);
    b.apply({ type: 'l2_update', symbol: 'X', mdSeq: 8, seq: 3, changes: [] });
    expect(b.stale).toBe(true);
  });
});
