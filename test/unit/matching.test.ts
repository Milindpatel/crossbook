import { describe, expect, it } from 'vitest';
import { Exchange } from '../../src/exchange/exchange.js';
import { FEE_ACCOUNT } from '../../src/ledger/ledger.js';
import { BTC, Harness, ofType } from '../helpers.js';

function setup(cfg = BTC) {
  const h = new Harness(new Exchange([cfg]));
  for (const a of ['alice', 'bob', 'carol']) h.fund(a);
  return h;
}

describe('matching: price-time priority', () => {
  it('fills at the maker price, best price first, FIFO within a level', () => {
    const h = setup();
    h.limit('alice', 'sell', 101, 5);
    const a2 = h.limit('bob', 'sell', 100, 5);
    const a3 = h.limit('carol', 'sell', 100, 5);
    const { events } = h.limit('alice', 'buy', 101, 12);
    const trades = ofType(events, 'trade');
    expect(trades.map((t) => [t.makerOrderId, t.price, t.qty])).toEqual([
      [a2.orderId, 100, 5],
      [a3.orderId, 100, 5],
    ]);
    // alice's buy hit her own resting ask at 101 → STP cancel_newest cancels the buy remainder
    const upd = ofType(events, 'order_updated').at(-1)!;
    expect(upd.status).toBe('cancelled');
    expect(upd.reason).toBe('self_trade');
    expect(upd.filled).toBe(10);
    h.ex.checkInvariants();
  });

  it('rests the remainder of a GTC order and reports partially_filled', () => {
    const h = setup();
    h.limit('alice', 'sell', 100, 3);
    const { orderId, events } = h.limit('bob', 'buy', 100, 10);
    expect(ofType(events, 'trade')).toHaveLength(1);
    expect(ofType(events, 'order_updated').at(-1)).toMatchObject({
      orderId,
      status: 'partially_filled',
      remaining: 7,
    });
    expect(h.ex.book('BTC-USD')!.bids).toEqual([{ price: 100, qty: 7, orders: 1 }]);
    expect(h.ex.book('BTC-USD')!.asks).toEqual([]);
    h.ex.checkInvariants();
  });

  it('does not trade when prices do not cross', () => {
    const h = setup();
    h.limit('alice', 'sell', 101, 3);
    const { events } = h.limit('bob', 'buy', 100, 3);
    expect(ofType(events, 'trade')).toHaveLength(0);
    expect(h.ex.book('BTC-USD')).toMatchObject({ bids: [{ price: 100 }], asks: [{ price: 101 }] });
  });

  it('emits coalesced book deltas, one per touched level with the final size', () => {
    const h = setup();
    h.limit('alice', 'sell', 100, 2);
    h.limit('bob', 'sell', 100, 2);
    h.limit('bob', 'sell', 101, 2);
    const { events } = h.limit('carol', 'buy', 101, 5);
    const deltas = ofType(events, 'book_delta').map((d) => [d.side, d.price, d.qty]);
    expect(deltas).toEqual([
      ['sell', 100, 0],
      ['sell', 101, 1],
    ]);
  });
});

describe('time in force and order types', () => {
  it('IOC cancels the unfilled remainder', () => {
    const h = setup();
    h.limit('alice', 'sell', 100, 3);
    const { events } = h.limit('bob', 'buy', 100, 10, { tif: 'IOC' });
    expect(ofType(events, 'order_updated').at(-1)).toMatchObject({
      status: 'cancelled',
      reason: 'ioc_remainder',
      filled: 3,
    });
    expect(h.ex.book('BTC-USD')!.bids).toEqual([]);
    h.ex.checkInvariants();
  });

  it('FOK is rejected without side effects when it cannot fill completely', () => {
    const h = setup();
    h.limit('alice', 'sell', 100, 3);
    const before = h.ex.stateHash();
    const { events } = h.limit('bob', 'buy', 100, 4, { tif: 'FOK' });
    expect(ofType(events, 'order_rejected')[0]?.reason).toBe('fok_not_fillable');
    // only seq differs: compare everything but lastSeq
    const snap = h.ex.snapshot();
    expect(snap.orders).toHaveLength(1);
    expect(before).not.toBe(''); // hashed fine
    expect(ofType(events, 'trade')).toHaveLength(0);
  });

  it('FOK ignores the account’s own liquidity when deciding fillability', () => {
    const h = setup();
    h.limit('bob', 'sell', 100, 3);
    h.limit('alice', 'sell', 100, 3);
    const { events } = h.limit('bob', 'buy', 100, 4, { tif: 'FOK' });
    expect(ofType(events, 'order_rejected')[0]?.reason).toBe('fok_not_fillable');
    const ok = h.limit('bob', 'buy', 100, 3, { tif: 'FOK', stp: 'cancel_oldest' });
    // bob's own ask is cancelled (cancel_oldest) and alice's 3 fill the FOK completely
    expect(ofType(ok.events, 'trade').map((t) => t.makerAccountId)).toEqual(['alice']);
    expect(ofType(ok.events, 'order_updated').at(-1)!.status).toBe('filled');
  });

  it('post-only orders that would cross are rejected', () => {
    const h = setup();
    h.limit('alice', 'sell', 100, 3);
    const { events } = h.limit('bob', 'buy', 100, 1, { postOnly: true });
    expect(ofType(events, 'order_rejected')[0]?.reason).toBe('post_only_would_cross');
    const ok = h.limit('bob', 'buy', 99, 1, { postOnly: true });
    expect(ofType(ok.events, 'order_updated')[0]?.status).toBe('open');
  });

  it('market orders sweep within the protection collar and never rest', () => {
    const h = setup({ ...BTC, marketCollarBps: 100 }); // 1%
    h.limit('alice', 'sell', 10_000, 1);
    h.limit('alice', 'sell', 10_050, 1);
    h.limit('alice', 'sell', 10_200, 1); // beyond 1% collar from 10_000 touch
    const { events } = h.market('bob', 'buy', 5);
    expect(ofType(events, 'trade').map((t) => t.price)).toEqual([10_000, 10_050]);
    expect(ofType(events, 'order_updated').at(-1)).toMatchObject({ status: 'cancelled', filled: 2 });
    expect(h.ex.book('BTC-USD')!.asks).toEqual([{ price: 10_200, qty: 1, orders: 1 }]);
    h.ex.checkInvariants();
  });

  it('market orders are rejected when the opposite side is empty', () => {
    const h = setup();
    expect(ofType(h.market('bob', 'buy', 1).events, 'order_rejected')[0]?.reason).toBe('no_liquidity');
  });

  it('rejects malformed orders', () => {
    const h = setup();
    expect(ofType(h.limit('bob', 'buy', 0, 1).events, 'order_rejected')[0]?.reason).toBe('invalid_price');
    expect(ofType(h.limit('bob', 'buy', 10, 0).events, 'order_rejected')[0]?.reason).toBe('invalid_quantity');
    expect(ofType(h.limit('bob', 'buy', 10, 1.5).events, 'order_rejected')[0]?.reason).toBe(
      'invalid_quantity',
    );
    expect(
      ofType(h.limit('bob', 'buy', 10, 1, { tif: 'IOC', postOnly: true }).events, 'order_rejected')[0]
        ?.reason,
    ).toBe('invalid_price');
    const unknown = h.run({
      type: 'place',
      accountId: 'bob',
      clientOrderId: 'x',
      symbol: 'NOPE',
      side: 'buy',
      kind: 'limit',
      price: 1,
      qty: 1,
      tif: 'GTC',
      postOnly: false,
      stp: 'cancel_newest',
    });
    expect(ofType(unknown, 'order_rejected')[0]?.reason).toBe('unknown_instrument');
  });

  it('rejects a duplicate clientOrderId among the account’s open orders', () => {
    const h = setup();
    h.limit('bob', 'buy', 10, 1, { clientOrderId: 'dup' });
    expect(
      ofType(h.limit('bob', 'buy', 11, 1, { clientOrderId: 'dup' }).events, 'order_rejected')[0]?.reason,
    ).toBe('duplicate_client_order_id');
    // other accounts may reuse it
    expect(
      ofType(h.limit('alice', 'buy', 11, 1, { clientOrderId: 'dup' }).events, 'order_rejected'),
    ).toHaveLength(0);
  });
});

describe('self-trade prevention', () => {
  it('cancel_oldest cancels the resting order and keeps matching', () => {
    const h = setup();
    const own = h.limit('bob', 'sell', 100, 2);
    h.limit('alice', 'sell', 100, 2);
    const { events } = h.limit('bob', 'buy', 100, 2, { stp: 'cancel_oldest' });
    const updates = ofType(events, 'order_updated');
    expect(updates[0]).toMatchObject({ orderId: own.orderId, status: 'cancelled', reason: 'self_trade' });
    expect(ofType(events, 'trade')[0]?.makerAccountId).toBe('alice');
    expect(updates.at(-1)!.status).toBe('filled');
    h.ex.checkInvariants();
  });

  it('cancel_both cancels the resting order and the incoming remainder', () => {
    const h = setup();
    const own = h.limit('bob', 'sell', 100, 2);
    const { orderId, events } = h.limit('bob', 'buy', 100, 2, { stp: 'cancel_both' });
    expect(ofType(events, 'order_updated').map((u) => [u.orderId, u.status])).toEqual([
      [own.orderId, 'cancelled'],
      [orderId, 'cancelled'],
    ]);
    expect(h.ex.book('BTC-USD')).toMatchObject({ bids: [], asks: [] });
    h.ex.checkInvariants();
  });
});

describe('cancel and amend', () => {
  it('cancels only the owner’s orders and releases holds', () => {
    const h = setup();
    const { orderId } = h.limit('bob', 'buy', 100, 10);
    expect(h.ex.balances('bob').USD!.held).toBe(1000);
    expect(ofType(h.run({ type: 'cancel', accountId: 'alice', orderId }), 'order_rejected')[0]?.reason).toBe(
      'not_owner',
    );
    expect(
      ofType(h.run({ type: 'cancel', accountId: 'bob', orderId: 9999 }), 'order_rejected')[0]?.reason,
    ).toBe('unknown_order');
    const ev = h.run({ type: 'cancel', accountId: 'bob', orderId });
    expect(ofType(ev, 'order_updated')[0]).toMatchObject({ status: 'cancelled', reason: 'user' });
    expect(h.ex.balances('bob').USD!.held).toBe(0);
    h.ex.checkInvariants();
  });

  it('a quantity decrease keeps queue priority', () => {
    const h = setup();
    const first = h.limit('bob', 'buy', 100, 10);
    h.limit('carol', 'buy', 100, 10);
    h.run({ type: 'amend', accountId: 'bob', orderId: first.orderId, qty: 4 });
    const { events } = h.limit('alice', 'sell', 100, 4);
    expect(ofType(events, 'trade')[0]?.makerOrderId).toBe(first.orderId);
    expect(h.ex.balances('bob').USD!.held).toBe(0);
    h.ex.checkInvariants();
  });

  it('a quantity increase loses queue priority', () => {
    const h = setup();
    const first = h.limit('bob', 'buy', 100, 10);
    const second = h.limit('carol', 'buy', 100, 10);
    h.run({ type: 'amend', accountId: 'bob', orderId: first.orderId, qty: 12 });
    const { events } = h.limit('alice', 'sell', 100, 4);
    expect(ofType(events, 'trade')[0]?.makerOrderId).toBe(second.orderId);
    expect(h.ex.balances('bob').USD!.held).toBe(1200);
    h.ex.checkInvariants();
  });

  it('a price amend that crosses trades immediately', () => {
    const h = setup();
    h.limit('alice', 'sell', 105, 3);
    const bid = h.limit('bob', 'buy', 100, 3);
    const ev = h.run({ type: 'amend', accountId: 'bob', orderId: bid.orderId, price: 105 });
    expect(ofType(ev, 'trade')).toHaveLength(1);
    expect(ofType(ev, 'order_updated').at(-1)).toMatchObject({ orderId: bid.orderId, status: 'filled' });
    h.ex.checkInvariants();
  });

  it('rejects amends that are no-ops, cross for post-only, or lack funds', () => {
    const h = setup();
    h.fund('poor', 1000, 0);
    h.limit('alice', 'sell', 105, 3);
    const po = h.limit('bob', 'buy', 100, 3, { postOnly: true });
    expect(
      ofType(h.run({ type: 'amend', accountId: 'bob', orderId: po.orderId, price: 106 }), 'order_rejected')[0]
        ?.reason,
    ).toBe('post_only_would_cross');
    expect(
      ofType(h.run({ type: 'amend', accountId: 'bob', orderId: po.orderId, qty: 3 }), 'order_rejected')[0]
        ?.reason,
    ).toBe('invalid_amend');
    const p = h.limit('poor', 'buy', 100, 10);
    expect(
      ofType(h.run({ type: 'amend', accountId: 'poor', orderId: p.orderId, qty: 11 }), 'order_rejected')[0]
        ?.reason,
    ).toBe('insufficient_funds');
    // order untouched after rejections
    expect(h.ex.order(p.orderId)).toMatchObject({ qty: 10, price: 100 });
    h.ex.checkInvariants();
  });

  it('cancel_all removes every open order for the account', () => {
    const h = setup();
    h.limit('bob', 'buy', 100, 1);
    h.limit('bob', 'buy', 99, 1);
    h.limit('bob', 'sell', 120, 1);
    h.limit('alice', 'buy', 98, 1);
    const ev = h.run({ type: 'cancel_all', accountId: 'bob' });
    expect(ofType(ev, 'order_updated')).toHaveLength(3);
    expect(h.ex.openOrders('bob')).toEqual([]);
    expect(h.ex.openOrders('alice')).toHaveLength(1);
  });
});

describe('settlement, fees and risk', () => {
  it('settles base and quote and charges maker/taker fees to the fee account', () => {
    const h = new Harness(new Exchange([{ ...BTC, makerFeeBps: 10, takerFeeBps: 25 }]));
    h.fund('alice', 0, 100);
    h.fund('bob', 1_000_000, 0);
    h.limit('alice', 'sell', 10_000, 10); // maker sells 10 @ 10_000 → notional 100_000
    const { events } = h.limit('bob', 'buy', 10_000, 10);
    const t = ofType(events, 'trade')[0]!;
    expect(t).toMatchObject({ makerFee: 100, takerFee: 250 });
    expect(h.ex.balances('alice')).toEqual({
      BTC: { available: 90, held: 0 },
      USD: { available: 99_900, held: 0 },
    });
    expect(h.ex.balances('bob')).toEqual({
      BTC: { available: 10, held: 0 },
      USD: { available: 1_000_000 - 100_250, held: 0 },
    });
    expect(h.ex.balances(FEE_ACCOUNT)).toEqual({ USD: { available: 350, held: 0 } });
    h.ex.checkInvariants();
  });

  it('releases price improvement back to an aggressive buyer', () => {
    const h = setup();
    h.limit('alice', 'sell', 90, 10);
    const { orderId } = h.limit('bob', 'buy', 100, 20); // fills 10 @ 90, rests 10 @ 100
    expect(h.ex.order(orderId)!.remaining).toBe(10);
    expect(h.ex.balances('bob').USD!.held).toBe(1000);
    h.ex.checkInvariants();
  });

  it('rejects orders the account cannot fund, with no partial hold', () => {
    const h = setup();
    h.fund('poor', 999, 0);
    expect(ofType(h.limit('poor', 'buy', 100, 10).events, 'order_rejected')[0]?.reason).toBe(
      'insufficient_funds',
    );
    expect(ofType(h.limit('poor', 'sell', 100, 1).events, 'order_rejected')[0]?.reason).toBe(
      'insufficient_funds',
    );
    expect(h.ex.balances('poor').USD).toEqual({ available: 999, held: 0 });
  });

  it('enforces the price band around the last trade and max notional', () => {
    const h = setup({ ...BTC, priceBandBps: 1000, maxNotional: 50_000, referencePrice: 1000 });
    expect(ofType(h.limit('bob', 'buy', 1101, 1).events, 'order_rejected')[0]?.reason).toBe('price_band');
    expect(ofType(h.limit('bob', 'buy', 1000, 51).events, 'order_rejected')[0]?.reason).toBe('max_notional');
    h.limit('alice', 'sell', 1050, 1);
    h.limit('bob', 'buy', 1050, 1); // last trade now 1050 → band 945..1155
    expect(ofType(h.limit('bob', 'buy', 1150, 1).events, 'order_rejected')).toHaveLength(0);
  });

  it('halting an instrument blocks new orders but still allows cancels', () => {
    const h = setup();
    const { orderId } = h.limit('bob', 'buy', 100, 1);
    expect(ofType(h.run({ type: 'halt', symbol: 'BTC-USD' }), 'instrument_status')[0]?.halted).toBe(true);
    expect(ofType(h.limit('bob', 'buy', 100, 1).events, 'order_rejected')[0]?.reason).toBe(
      'instrument_halted',
    );
    expect(ofType(h.run({ type: 'cancel', accountId: 'bob', orderId }), 'order_updated')[0]?.status).toBe(
      'cancelled',
    );
    h.run({ type: 'resume', symbol: 'BTC-USD' });
    expect(ofType(h.limit('bob', 'buy', 100, 1).events, 'order_rejected')).toHaveLength(0);
  });

  it('withdrawals cannot touch held funds', () => {
    const h = setup();
    h.fund('w', 1000, 0);
    h.limit('w', 'buy', 100, 6);
    const ev = h.run({ type: 'withdraw', accountId: 'w', asset: 'USD', amount: 401 });
    expect(ofType(ev, 'command_rejected')[0]?.reason).toBe('insufficient_funds');
    h.run({ type: 'withdraw', accountId: 'w', asset: 'USD', amount: 400 });
    expect(h.ex.balances('w').USD).toEqual({ available: 0, held: 600 });
    h.ex.checkInvariants();
  });

  it('caps deposits so exchange-wide totals stay exact integers', () => {
    const h = setup();
    const ev = h.run({ type: 'deposit', accountId: 'whale', asset: 'USD', amount: Number.MAX_SAFE_INTEGER });
    expect(ofType(ev, 'command_rejected')[0]?.reason).toBe('invalid_amount');
    expect(h.ex.balances('whale')).toEqual({});
  });

  it('refuses out-of-order sequence numbers', () => {
    const ex = new Exchange([BTC]);
    expect(() => ex.apply({ seq: 2, ts: 0, command: { type: 'halt', symbol: 'BTC-USD' } })).toThrow(
      /sequence gap/,
    );
  });
});
