import { describe, expect, it } from 'vitest';
import { OrderBook } from '../../src/engine/order-book.js';
import type { RestingOrder, Side } from '../../src/engine/types.js';

let id = 0;
function order(side: Side, price: number, qty: number): RestingOrder {
  id++;
  return {
    orderId: id,
    clientOrderId: `c${id}`,
    accountId: 'a',
    symbol: 'X',
    side,
    price,
    qty,
    remaining: qty,
    filled: 0,
    tif: 'GTC',
    postOnly: false,
    stp: 'cancel_newest',
    prioritySeq: id,
    createdSeq: id,
  };
}

describe('OrderBook', () => {
  it('keeps bids descending and asks ascending', () => {
    const b = new OrderBook('X');
    for (const p of [100, 105, 95, 101]) b.add(order('buy', p, 1));
    for (const p of [110, 107, 120, 108]) b.add(order('sell', p, 1));
    expect(b.bids.depth().map((l) => l.price)).toEqual([105, 101, 100, 95]);
    expect(b.asks.depth().map((l) => l.price)).toEqual([107, 108, 110, 120]);
    expect(b.bestBid()).toBe(105);
    expect(b.bestAsk()).toBe(107);
  });

  it('aggregates quantity per level and preserves FIFO order', () => {
    const b = new OrderBook('X');
    const o1 = order('buy', 100, 3);
    const o2 = order('buy', 100, 5);
    const o3 = order('buy', 100, 2);
    [o1, o2, o3].forEach((o) => b.add(o));
    expect(b.bids.depth()).toEqual([{ price: 100, qty: 10, orders: 3 }]);
    expect([...b.bids.best()!.orders()].map((o) => o.orderId)).toEqual([o1.orderId, o2.orderId, o3.orderId]);
  });

  it('removes from the middle of a queue in O(1) and drops empty levels', () => {
    const b = new OrderBook('X');
    const o1 = order('sell', 100, 1);
    const o2 = order('sell', 100, 1);
    const o3 = order('sell', 101, 1);
    [o1, o2, o3].forEach((o) => b.add(o));
    b.remove(o1.orderId);
    expect([...b.asks.best()!.orders()].map((o) => o.orderId)).toEqual([o2.orderId]);
    b.remove(o2.orderId);
    expect(b.bestAsk()).toBe(101);
    expect(b.asks.levelCount).toBe(1);
    expect(b.remove(999)).toBeUndefined();
  });

  it('reduce keeps the order in place and updates the level total', () => {
    const b = new OrderBook('X');
    const o1 = order('buy', 100, 10);
    const o2 = order('buy', 100, 10);
    b.add(o1);
    b.add(o2);
    b.reduce(o1.orderId, 4);
    expect(b.get(o1.orderId)!.remaining).toBe(6);
    expect(b.bids.best()!.totalQty).toBe(16);
    expect(b.bids.best()!.head!.order.orderId).toBe(o1.orderId);
    expect(() => b.reduce(o1.orderId, 7)).toThrow();
  });

  it('rejects duplicate order ids', () => {
    const b = new OrderBook('X');
    const o = order('buy', 1, 1);
    b.add(o);
    expect(() => b.add(o)).toThrow(/already resting/);
  });
});
