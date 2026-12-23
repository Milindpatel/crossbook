import type { Side } from '../engine/types.js';
import type { StreamMessage } from './hub.js';

/**
 * Reference client-side order book builder for the L2 feed: apply a snapshot, then deltas
 * whose mdSeq is exactly last+1. Any gap flips `stale` so the caller resubscribes.
 */
export class L2Book {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  mdSeq = -1;
  stale = true;

  constructor(readonly symbol: string) {}

  apply(msg: StreamMessage): void {
    if (msg.type === 'l2_snapshot' && msg.symbol === this.symbol) {
      this.bids.clear();
      this.asks.clear();
      for (const l of msg.bids) this.bids.set(l.price, l.qty);
      for (const l of msg.asks) this.asks.set(l.price, l.qty);
      this.mdSeq = msg.mdSeq;
      this.stale = false;
      return;
    }
    if (msg.type !== 'l2_update' || msg.symbol !== this.symbol || this.stale) return;
    if (msg.mdSeq !== this.mdSeq + 1) {
      this.stale = true;
      return;
    }
    for (const c of msg.changes) {
      const side = c.side === 'buy' ? this.bids : this.asks;
      if (c.qty === 0) side.delete(c.price);
      else side.set(c.price, c.qty);
    }
    this.mdSeq = msg.mdSeq;
  }

  levels(side: Side): Array<{ price: number; qty: number }> {
    const m = side === 'buy' ? this.bids : this.asks;
    return [...m.entries()]
      .map(([price, qty]) => ({ price, qty }))
      .sort((a, b) => (side === 'buy' ? b.price - a.price : a.price - b.price));
  }
}
