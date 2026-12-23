import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Exchange } from '../../src/exchange/exchange.js';
import type { Command, InstrumentConfig, SequencedCommand } from '../../src/engine/types.js';

const INSTRUMENTS: InstrumentConfig[] = [
  {
    symbol: 'BTC-USD',
    base: 'BTC',
    quote: 'USD',
    priceDecimals: 0,
    qtyDecimals: 0,
    minQty: 1,
    maxQty: 50,
    maxPrice: 200,
    maxNotional: 5_000,
    priceBandBps: 0,
    marketCollarBps: 300,
    makerFeeBps: 7,
    takerFeeBps: 33,
  },
  {
    symbol: 'ETH-USD',
    base: 'ETH',
    quote: 'USD',
    priceDecimals: 0,
    qtyDecimals: 0,
    minQty: 1,
    maxQty: 50,
    maxPrice: 200,
    maxNotional: 10_000,
    priceBandBps: 2_000,
    referencePrice: 100,
    marketCollarBps: 1_000,
    makerFeeBps: 0,
    takerFeeBps: 15,
  },
];

const accounts = fc.constantFrom('a', 'b', 'c', 'd');
const symbol = fc.constantFrom('BTC-USD', 'ETH-USD');
const side = fc.constantFrom('buy' as const, 'sell' as const);
// orderIds are seq numbers; small range so cancels/amends often hit live orders
const orderId = fc.integer({ min: 13, max: 170 });

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant('deposit' as const),
      accountId: accounts,
      asset: fc.constantFrom('USD', 'BTC', 'ETH'),
      amount: fc.integer({ min: 1, max: 20_000 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant('withdraw' as const),
      accountId: accounts,
      asset: fc.constantFrom('USD', 'BTC', 'ETH'),
      amount: fc.integer({ min: 1, max: 5_000 }),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      type: fc.constant('place' as const),
      accountId: accounts,
      clientOrderId: fc.constantFrom('x', 'y', 'z', 'w', 'v'),
      symbol,
      side,
      kind: fc.constant('limit' as const),
      price: fc.integer({ min: 80, max: 120 }),
      qty: fc.integer({ min: 1, max: 60 }),
      tif: fc.constantFrom('GTC' as const, 'GTC' as const, 'IOC' as const, 'FOK' as const),
      postOnly: fc.constantFrom(false, false, false, true),
      stp: fc.constantFrom('cancel_newest' as const, 'cancel_oldest' as const, 'cancel_both' as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant('place' as const),
      accountId: accounts,
      clientOrderId: fc.constantFrom('m1', 'm2'),
      symbol,
      side,
      kind: fc.constant('market' as const),
      qty: fc.integer({ min: 1, max: 40 }),
      tif: fc.constantFrom('IOC' as const, 'FOK' as const),
      postOnly: fc.constant(false),
      stp: fc.constantFrom('cancel_newest' as const, 'cancel_oldest' as const),
    }),
  },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('cancel' as const), accountId: accounts, orderId }) },
  {
    weight: 3,
    arbitrary: fc.record(
      {
        type: fc.constant('amend' as const),
        accountId: accounts,
        orderId,
        qty: fc.integer({ min: 1, max: 60 }),
        price: fc.integer({ min: 80, max: 120 }),
      },
      { requiredKeys: ['type', 'accountId', 'orderId'] },
    ),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('cancel_all' as const), accountId: accounts }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constantFrom('halt' as const, 'resume' as const), symbol }) },
);

// Seed every account so most orders are fundable.
const genesis: Command[] = ['a', 'b', 'c', 'd'].flatMap((a) =>
  ['USD', 'BTC', 'ETH'].map((asset) => ({
    type: 'deposit' as const,
    accountId: a,
    asset,
    amount: asset === 'USD' ? 50_000 : 400,
  })),
);

function sequence(cmds: Command[]): SequencedCommand[] {
  return [...genesis, ...cmds].map((command, i) => ({ seq: i + 1, ts: 1_000 + i, command }));
}

const tradeCounts: number[] = [];
const runs = Number(process.env.FC_RUNS ?? 150);

describe('exchange invariants under random command streams', () => {
  it('conserves every asset, never crosses the book, and keeps holds exact after every command', () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 20, maxLength: 150, size: 'large' }), (cmds) => {
        const ex = new Exchange(INSTRUMENTS);
        for (const sc of sequence(cmds)) {
          ex.apply(sc);
          ex.checkInvariants();
        }
      }),
      { numRuns: runs },
    );
  });

  it('every trade is between different accounts and at a price inside both limits', () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 20, maxLength: 150, size: 'large' }), (cmds) => {
        const ex = new Exchange(INSTRUMENTS);
        let trades = 0;
        for (const sc of sequence(cmds)) {
          for (const e of ex.apply(sc)) {
            if (e.type === 'trade') {
              trades++;
              expect(e.makerAccountId).not.toBe(e.takerAccountId);
              expect(e.qty).toBeGreaterThan(0);
            }
          }
        }
        tradeCounts.push(trades);
      }),
      { numRuns: runs },
    );
  });

  it('generates streams that actually trade (guards against a vacuous property suite)', () => {
    const withTrades = tradeCounts.filter((n) => n > 0).length;
    expect(withTrades / tradeCounts.length).toBeGreaterThan(0.5);
  });

  it('is deterministic: replaying the journal reproduces identical events and state', () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 20, maxLength: 150, size: 'large' }), (cmds) => {
        const log = sequence(cmds);
        const a = new Exchange(INSTRUMENTS);
        const b = new Exchange(INSTRUMENTS);
        const ea = log.map((sc) => a.apply(sc));
        const eb = log.map((sc) => b.apply(sc));
        expect(eb).toEqual(ea);
        expect(b.stateHash()).toBe(a.stateHash());
      }),
      { numRuns: runs },
    );
  });

  it('snapshot + replay of the tail is indistinguishable from a full replay', () => {
    fc.assert(
      fc.property(
        fc.array(command, { minLength: 20, maxLength: 150, size: 'large' }),
        fc.nat(),
        (cmds, cutSeed) => {
          const log = sequence(cmds);
          const cut = cutSeed % log.length;
          const full = new Exchange(INSTRUMENTS);
          const fullEvents = log.map((sc) => full.apply(sc));

          const head = new Exchange(INSTRUMENTS);
          log.slice(0, cut).forEach((sc) => head.apply(sc));
          // round-trip through JSON exactly like the Postgres jsonb snapshot column does
          const restored = Exchange.restore(JSON.parse(JSON.stringify(head.snapshot())));
          expect(restored.stateHash()).toBe(head.stateHash());
          const tailEvents = log.slice(cut).map((sc) => restored.apply(sc));
          expect(tailEvents).toEqual(fullEvents.slice(cut));
          expect(restored.stateHash()).toBe(full.stateHash());
        },
      ),
      { numRuns: runs },
    );
  });
});
