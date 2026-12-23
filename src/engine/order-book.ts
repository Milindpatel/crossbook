import type { RestingOrder, Side } from './types.js';

interface Node {
  order: RestingOrder;
  level: PriceLevel;
  prev: Node | null;
  next: Node | null;
}

/** FIFO queue of resting orders at one price. Doubly linked so cancels are O(1). */
export class PriceLevel {
  head: Node | null = null;
  tail: Node | null = null;
  totalQty = 0;
  count = 0;

  constructor(readonly price: number) {}

  push(order: RestingOrder): Node {
    const node: Node = { order, level: this, prev: this.tail, next: null };
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
    this.totalQty += order.remaining;
    this.count++;
    return node;
  }

  unlink(node: Node): void {
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;
    node.prev = node.next = null;
    this.totalQty -= node.order.remaining;
    this.count--;
  }

  *orders(): IterableIterator<RestingOrder> {
    for (let n = this.head; n; n = n.next) yield n.order;
  }
}

/**
 * One side of the book. Prices are kept in a sorted array (best first) next to a Map of
 * levels. Insert of a *new* price level is O(log n) search + O(n) shift, which is fine for
 * the hundreds of live levels a real book has near the touch; a B-tree is on the roadmap.
 */
export class BookSide {
  private readonly prices: number[] = [];
  private readonly levels = new Map<number, PriceLevel>();

  constructor(readonly side: Side) {}

  /** True if price a is strictly better than b for this side. */
  better(a: number, b: number): boolean {
    return this.side === 'buy' ? a > b : a < b;
  }

  best(): PriceLevel | undefined {
    const p = this.prices[0];
    return p === undefined ? undefined : this.levels.get(p);
  }

  level(price: number): PriceLevel | undefined {
    return this.levels.get(price);
  }

  getOrCreate(price: number): PriceLevel {
    let lvl = this.levels.get(price);
    if (lvl) return lvl;
    lvl = new PriceLevel(price);
    this.levels.set(price, lvl);
    // binary search for insertion index, best price first
    let lo = 0;
    let hi = this.prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.better(this.prices[mid]!, price)) lo = mid + 1;
      else hi = mid;
    }
    this.prices.splice(lo, 0, price);
    return lvl;
  }

  dropIfEmpty(level: PriceLevel): void {
    if (level.count > 0) return;
    this.levels.delete(level.price);
    const i = this.indexOf(level.price);
    if (i >= 0) this.prices.splice(i, 1);
  }

  private indexOf(price: number): number {
    let lo = 0;
    let hi = this.prices.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const p = this.prices[mid]!;
      if (p === price) return mid;
      if (this.better(p, price)) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** Levels best-first. */
  *iterLevels(): IterableIterator<PriceLevel> {
    for (const p of this.prices) yield this.levels.get(p)!;
  }

  depth(maxLevels = Infinity): Array<{ price: number; qty: number; orders: number }> {
    const out: Array<{ price: number; qty: number; orders: number }> = [];
    for (const lvl of this.iterLevels()) {
      if (out.length >= maxLevels) break;
      out.push({ price: lvl.price, qty: lvl.totalQty, orders: lvl.count });
    }
    return out;
  }

  get levelCount(): number {
    return this.prices.length;
  }
}

export class OrderBook {
  readonly bids = new BookSide('buy');
  readonly asks = new BookSide('sell');
  private readonly index = new Map<number, Node>();

  constructor(readonly symbol: string) {}

  sideOf(side: Side): BookSide {
    return side === 'buy' ? this.bids : this.asks;
  }

  opposite(side: Side): BookSide {
    return side === 'buy' ? this.asks : this.bids;
  }

  get(orderId: number): RestingOrder | undefined {
    return this.index.get(orderId)?.order;
  }

  has(orderId: number): boolean {
    return this.index.has(orderId);
  }

  /** Append to the back of the queue at the order's price. */
  add(order: RestingOrder): void {
    if (this.index.has(order.orderId)) throw new Error(`order ${order.orderId} already resting`);
    const lvl = this.sideOf(order.side).getOrCreate(order.price);
    this.index.set(order.orderId, lvl.push(order));
  }

  remove(orderId: number): RestingOrder | undefined {
    const node = this.index.get(orderId);
    if (!node) return undefined;
    const side = this.sideOf(node.order.side);
    node.level.unlink(node);
    side.dropIfEmpty(node.level);
    this.index.delete(orderId);
    return node.order;
  }

  /** Reduce remaining qty in place (keeps queue priority). */
  reduce(orderId: number, by: number): void {
    const node = this.index.get(orderId);
    if (!node) throw new Error(`order ${orderId} not resting`);
    if (by <= 0 || by > node.order.remaining) throw new Error('invalid reduce');
    node.order.remaining -= by;
    node.level.totalQty -= by;
  }

  /** Every resting order in deterministic priority order (bids best-first then asks). */
  *allOrders(): IterableIterator<RestingOrder> {
    for (const side of [this.bids, this.asks]) {
      for (const lvl of side.iterLevels()) yield* lvl.orders();
    }
  }

  get size(): number {
    return this.index.size;
  }

  bestBid(): number | undefined {
    return this.bids.best()?.price;
  }

  bestAsk(): number | undefined {
    return this.asks.best()?.price;
  }
}
