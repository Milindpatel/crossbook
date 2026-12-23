import { createHash } from 'node:crypto';
import { OrderBook } from '../engine/order-book.js';
import type {
  CancelReason,
  Command,
  ExchangeEvent,
  InstrumentConfig,
  OrderStatus,
  RejectReason,
  RestingOrder,
  SequencedCommand,
  Side,
} from '../engine/types.js';
import { FEE_ACCOUNT, Ledger, LedgerError } from '../ledger/ledger.js';
import {
  checkNotional,
  checkPriceBand,
  checkShape,
  feeFor,
  holdAsset,
  marketCollar,
  requiredHold,
  validateInstrument,
} from '../risk/risk.js';

interface InstrumentState {
  config: InstrumentConfig;
  book: OrderBook;
  halted: boolean;
  lastPrice?: number;
}

export interface ExchangeSnapshot {
  version: 1;
  lastSeq: number;
  nextTradeId: number;
  instruments: Array<{ config: InstrumentConfig; halted: boolean; lastPrice: number | null }>;
  /** Resting orders per symbol in exact queue-priority order, with their outstanding hold. */
  orders: Array<{ order: RestingOrder; hold: number }>;
  ledger: ReturnType<Ledger['snapshot']>;
}

class Rejection extends Error {
  constructor(readonly reason: RejectReason) {
    super(reason);
  }
}

/**
 * The deterministic state machine at the heart of crossbook. `apply` takes one sequenced
 * command and returns the events it produced. It reads no clock, no randomness and no I/O,
 * so replaying the same journal always reproduces the same state and the same events.
 */
export class Exchange {
  private readonly instruments = new Map<string, InstrumentState>();
  private ledger = new Ledger();
  /** Outstanding hold per resting order (asset implied by side). */
  private readonly holds = new Map<number, number>();
  /** accountId -> clientOrderId -> orderId, for open orders only. */
  private readonly clientIds = new Map<string, Map<string, number>>();
  private nextTradeId = 1;
  private lastSeq = 0;

  // per-command scratch
  private events: ExchangeEvent[] = [];
  private dirtyLevels = new Map<string, { book: OrderBook; side: Side; price: number }>();
  private seq = 0;
  private ts = 0;

  constructor(instruments: InstrumentConfig[] = []) {
    for (const cfg of instruments) this.addInstrument(cfg);
  }

  private addInstrument(cfg: InstrumentConfig): void {
    validateInstrument(cfg);
    if (this.instruments.has(cfg.symbol)) throw new Error(`duplicate instrument ${cfg.symbol}`);
    this.instruments.set(cfg.symbol, { config: { ...cfg }, book: new OrderBook(cfg.symbol), halted: false });
  }

  get sequence(): number {
    return this.lastSeq;
  }

  apply(sc: SequencedCommand): ExchangeEvent[] {
    if (sc.seq !== this.lastSeq + 1) {
      throw new Error(`sequence gap: expected ${this.lastSeq + 1}, got ${sc.seq}`);
    }
    this.seq = sc.seq;
    this.ts = sc.ts;
    this.events = [];
    this.dirtyLevels.clear();
    try {
      this.dispatch(sc.command);
    } catch (err) {
      if (err instanceof Rejection) {
        // Rejections are raised before any state mutation; see dispatch helpers.
        this.events.push(this.rejectionEvent(sc.command, err.reason));
      } else {
        throw err; // a bug: crash loudly rather than diverge from the journal
      }
    }
    this.lastSeq = sc.seq;
    this.flushDeltas();
    for (const b of this.ledger.drainDirty()) {
      this.events.push({ type: 'balance', seq: this.seq, ...b });
    }
    return this.events;
  }

  private rejectionEvent(cmd: Command, reason: RejectReason): ExchangeEvent {
    if (cmd.type === 'place') {
      return {
        type: 'order_rejected',
        seq: this.seq,
        accountId: cmd.accountId,
        clientOrderId: cmd.clientOrderId,
        reason,
      };
    }
    if (cmd.type === 'cancel' || cmd.type === 'amend') {
      return {
        type: 'order_rejected',
        seq: this.seq,
        accountId: cmd.accountId,
        orderId: cmd.orderId,
        reason,
      };
    }
    return {
      type: 'command_rejected',
      seq: this.seq,
      reason,
      ...('accountId' in cmd ? { accountId: cmd.accountId } : {}),
    };
  }

  private dispatch(cmd: Command): void {
    switch (cmd.type) {
      case 'deposit':
        if (!Number.isSafeInteger(cmd.amount) || cmd.amount <= 0) throw new Rejection('invalid_amount');
        // Keep the whole-exchange total of every asset an exact integer, so that
        // conservation can be checked (and balances summed) without float error.
        if (this.ledger.externalTotal(cmd.asset) + cmd.amount > Number.MAX_SAFE_INTEGER) {
          throw new Rejection('invalid_amount');
        }
        this.ledger.deposit(cmd.accountId, cmd.asset, cmd.amount);
        return;
      case 'withdraw':
        if (!Number.isSafeInteger(cmd.amount) || cmd.amount <= 0) throw new Rejection('invalid_amount');
        if (this.ledger.get(cmd.accountId, cmd.asset).available < cmd.amount) {
          throw new Rejection('insufficient_funds');
        }
        this.ledger.withdraw(cmd.accountId, cmd.asset, cmd.amount);
        return;
      case 'place':
        return this.place(cmd);
      case 'cancel':
        return this.cancel(cmd.accountId, cmd.orderId);
      case 'amend':
        return this.amend(cmd);
      case 'cancel_all':
        return this.cancelAll(cmd.accountId, cmd.symbol);
      case 'halt':
      case 'resume': {
        const inst = this.instrument(cmd.symbol);
        inst.halted = cmd.type === 'halt';
        this.events.push({
          type: 'instrument_status',
          seq: this.seq,
          symbol: cmd.symbol,
          halted: inst.halted,
        });
        return;
      }
    }
  }

  private instrument(symbol: string): InstrumentState {
    const inst = this.instruments.get(symbol);
    if (!inst) throw new Rejection('unknown_instrument');
    return inst;
  }

  private reference(inst: InstrumentState): number | undefined {
    return inst.lastPrice ?? inst.config.referencePrice;
  }

  // ---------------------------------------------------------------- place

  private place(cmd: Extract<Command, { type: 'place' }>): void {
    const inst = this.instrument(cmd.symbol);
    const cfg = inst.config;
    if (inst.halted) throw new Rejection('instrument_halted');
    const shape = checkShape(cfg, cmd);
    if (shape) throw new Rejection(shape);
    if (this.clientIds.get(cmd.accountId)?.has(cmd.clientOrderId)) {
      throw new Rejection('duplicate_client_order_id');
    }

    let price: number;
    if (cmd.kind === 'market') {
      const touch = inst.book.opposite(cmd.side).best()?.price;
      if (touch === undefined) throw new Rejection('no_liquidity');
      price = marketCollar(cfg, cmd.side, touch);
    } else {
      price = cmd.price!;
      const band = checkPriceBand(cfg, price, this.reference(inst));
      if (band) throw new Rejection(band);
    }
    const notional = checkNotional(cfg, price, cmd.qty);
    if (notional) throw new Rejection(notional);

    if (cmd.postOnly && this.crosses(inst.book, cmd.side, price)) {
      throw new Rejection('post_only_would_cross');
    }
    if (cmd.tif === 'FOK' && this.fillableQty(inst.book, cmd.side, price, cmd.accountId, cmd.qty) < cmd.qty) {
      throw new Rejection('fok_not_fillable');
    }
    const asset = holdAsset(cfg, cmd.side);
    const hold = requiredHold(cfg, cmd.side, price, cmd.qty);
    if (this.ledger.get(cmd.accountId, asset).available < hold) throw new Rejection('insufficient_funds');

    // ---- all checks passed; from here on we mutate state ----
    this.ledger.hold(cmd.accountId, asset, hold);
    const order: RestingOrder = {
      orderId: this.seq,
      clientOrderId: cmd.clientOrderId,
      accountId: cmd.accountId,
      symbol: cmd.symbol,
      side: cmd.side,
      price,
      qty: cmd.qty,
      remaining: cmd.qty,
      filled: 0,
      tif: cmd.tif,
      postOnly: cmd.postOnly,
      stp: cmd.stp,
      prioritySeq: this.seq,
      createdSeq: this.seq,
    };
    this.holds.set(order.orderId, hold);
    this.events.push({ type: 'order_accepted', seq: this.seq, order: { ...order } });
    this.execute(inst, order);
  }

  private crosses(book: OrderBook, side: Side, price: number): boolean {
    const best = book.opposite(side).best()?.price;
    if (best === undefined) return false;
    return side === 'buy' ? best <= price : best >= price;
  }

  /** Quantity available to `accountId` at or better than `limit`, ignoring its own orders. */
  private fillableQty(book: OrderBook, side: Side, limit: number, accountId: string, need: number): number {
    let total = 0;
    for (const lvl of book.opposite(side).iterLevels()) {
      if (side === 'buy' ? lvl.price > limit : lvl.price < limit) break;
      for (const o of lvl.orders()) {
        if (o.accountId !== accountId) total += o.remaining;
        if (total >= need) return total;
      }
    }
    return total;
  }

  /**
   * Match `taker` against the book (price-time priority, maker price), then rest or cancel
   * the remainder according to its time in force. Holds for `taker` must already be in place.
   */
  private execute(inst: InstrumentState, taker: RestingOrder): void {
    const book = inst.book;
    const opp = book.opposite(taker.side);
    let killedByStp = false;

    outer: while (taker.remaining > 0) {
      const lvl = opp.best();
      if (!lvl) break;
      if (taker.side === 'buy' ? lvl.price > taker.price : lvl.price < taker.price) break;

      while (taker.remaining > 0 && lvl.head) {
        const maker = lvl.head.order;
        if (maker.accountId === taker.accountId) {
          const mode = taker.stp;
          if (mode === 'cancel_oldest' || mode === 'cancel_both') {
            this.cancelResting(inst, maker, 'self_trade');
          }
          if (mode === 'cancel_newest' || mode === 'cancel_both') {
            killedByStp = true;
            break outer;
          }
          continue;
        }
        this.fill(inst, maker, taker);
      }
    }

    const takerAsset = holdAsset(inst.config, taker.side);
    if (taker.remaining === 0) {
      this.releaseAll(taker, takerAsset);
      this.pushUpdate(taker, 'filled');
      return;
    }
    if (killedByStp || taker.tif !== 'GTC') {
      this.releaseAll(taker, takerAsset);
      this.pushUpdate(taker, 'cancelled', killedByStp ? 'self_trade' : 'ioc_remainder');
      return;
    }
    book.add(taker);
    this.markLevel(book, taker.side, taker.price);
    let ids = this.clientIds.get(taker.accountId);
    if (!ids) {
      ids = new Map();
      this.clientIds.set(taker.accountId, ids);
    }
    ids.set(taker.clientOrderId, taker.orderId);
    this.pushUpdate(taker, taker.filled > 0 ? 'partially_filled' : 'open');
  }

  private fill(inst: InstrumentState, maker: RestingOrder, taker: RestingOrder): void {
    const cfg = inst.config;
    const qty = Math.min(maker.remaining, taker.remaining);
    const px = maker.price;
    const notional = px * qty;
    const buyer = taker.side === 'buy' ? taker : maker;
    const seller = taker.side === 'buy' ? maker : taker;
    const buyerFeeBps = buyer === taker ? cfg.takerFeeBps : cfg.makerFeeBps;
    const sellerFeeBps = seller === taker ? cfg.takerFeeBps : cfg.makerFeeBps;
    const buyerFee = feeFor(notional, buyerFeeBps);
    const sellerFee = feeFor(notional, sellerFeeBps);

    // Buyer: pay notional + fee out of its quote hold, receive base.
    this.consumeHold(buyer, notional + buyerFee, (l) => {
      l.transferHeld(buyer.accountId, seller.accountId, cfg.quote, notional);
      l.transferHeld(buyer.accountId, FEE_ACCOUNT, cfg.quote, buyerFee);
    });
    // Seller: deliver base out of its base hold, pay fee out of proceeds.
    this.consumeHold(seller, qty, (l) => {
      l.transferHeld(seller.accountId, buyer.accountId, cfg.base, qty);
    });
    this.ledger.transferAvailable(seller.accountId, FEE_ACCOUNT, cfg.quote, sellerFee);

    // Book bookkeeping. `reduce` shrinks maker.remaining (and the level total) in place.
    if (qty === maker.remaining) {
      inst.book.remove(maker.orderId);
      maker.remaining = 0;
    } else {
      inst.book.reduce(maker.orderId, qty);
    }
    this.markLevel(inst.book, maker.side, maker.price);
    maker.filled += qty;
    taker.remaining -= qty;
    taker.filled += qty;
    inst.lastPrice = px;

    // Excess hold the buyer no longer needs (it bought below its limit) goes back.
    this.trimHold(inst.config, buyer);

    this.events.push({
      type: 'trade',
      seq: this.seq,
      tradeId: this.nextTradeId++,
      symbol: cfg.symbol,
      price: px,
      qty,
      aggressor: taker.side,
      makerOrderId: maker.orderId,
      takerOrderId: taker.orderId,
      makerAccountId: maker.accountId,
      takerAccountId: taker.accountId,
      makerFee: maker === buyer ? buyerFee : sellerFee,
      takerFee: taker === buyer ? buyerFee : sellerFee,
      ts: this.ts,
    });

    if (maker.remaining === 0) {
      this.releaseAll(maker, holdAsset(cfg, maker.side));
      this.forgetClientId(maker);
      this.pushUpdate(maker, 'filled');
    } else {
      this.pushUpdate(maker, 'partially_filled');
    }
  }

  private consumeHold(order: RestingOrder, amount: number, move: (l: Ledger) => void): void {
    const h = this.holds.get(order.orderId) ?? 0;
    if (amount > h) throw new Error(`hold underflow on order ${order.orderId}: ${amount} > ${h}`);
    move(this.ledger);
    this.holds.set(order.orderId, h - amount);
  }

  /** Release whatever a buy order holds beyond what its remaining quantity needs. */
  private trimHold(cfg: InstrumentConfig, order: RestingOrder): void {
    const remaining = order.remaining;
    const need = requiredHold(cfg, order.side, order.price, remaining);
    const h = this.holds.get(order.orderId) ?? 0;
    if (h > need) {
      this.ledger.release(order.accountId, holdAsset(cfg, order.side), h - need);
      this.holds.set(order.orderId, need);
    }
  }

  private releaseAll(order: RestingOrder, asset: string): void {
    const h = this.holds.get(order.orderId) ?? 0;
    if (h > 0) this.ledger.release(order.accountId, asset, h);
    this.holds.delete(order.orderId);
  }

  private forgetClientId(order: RestingOrder): void {
    const ids = this.clientIds.get(order.accountId);
    if (ids?.get(order.clientOrderId) === order.orderId) {
      ids.delete(order.clientOrderId);
      if (ids.size === 0) this.clientIds.delete(order.accountId);
    }
  }

  private pushUpdate(order: RestingOrder, status: OrderStatus, reason?: CancelReason): void {
    this.events.push({
      type: 'order_updated',
      seq: this.seq,
      orderId: order.orderId,
      accountId: order.accountId,
      symbol: order.symbol,
      status,
      filled: order.filled,
      remaining: status === 'cancelled' ? 0 : order.remaining,
      price: order.price,
      ...(reason ? { reason } : {}),
    });
  }

  private markLevel(book: OrderBook, side: Side, price: number): void {
    this.dirtyLevels.set(`${book.symbol}|${side}|${price}`, { book, side, price });
  }

  private flushDeltas(): void {
    for (const { book, side, price } of this.dirtyLevels.values()) {
      const qty = book.sideOf(side).level(price)?.totalQty ?? 0;
      this.events.push({ type: 'book_delta', seq: this.seq, symbol: book.symbol, side, price, qty });
    }
    this.dirtyLevels.clear();
  }

  // ---------------------------------------------------------------- cancel / amend

  private ownedResting(accountId: string, orderId: number): { inst: InstrumentState; order: RestingOrder } {
    for (const inst of this.instruments.values()) {
      const order = inst.book.get(orderId);
      if (order) {
        if (order.accountId !== accountId) throw new Rejection('not_owner');
        return { inst, order };
      }
    }
    throw new Rejection('unknown_order');
  }

  private cancel(accountId: string, orderId: number): void {
    const { inst, order } = this.ownedResting(accountId, orderId);
    this.cancelResting(inst, order, 'user');
  }

  private cancelResting(inst: InstrumentState, order: RestingOrder, reason: CancelReason): void {
    inst.book.remove(order.orderId);
    this.markLevel(inst.book, order.side, order.price);
    this.releaseAll(order, holdAsset(inst.config, order.side));
    this.forgetClientId(order);
    this.pushUpdate(order, 'cancelled', reason);
  }

  private cancelAll(accountId: string, symbol?: string): void {
    const targets = symbol ? [this.instrument(symbol)] : [...this.instruments.values()];
    for (const inst of targets) {
      const mine = [...inst.book.allOrders()].filter((o) => o.accountId === accountId);
      for (const o of mine) this.cancelResting(inst, o, 'user');
    }
  }

  /**
   * Amend semantics (matching most venues):
   *  - quantity decrease at the same price keeps queue priority;
   *  - any price change or quantity increase is a cancel/replace that loses priority and
   *    may trade immediately if the new price crosses (post-only orders are rejected instead).
   * `qty` is the new *total* quantity, so it must exceed what has already filled.
   */
  private amend(cmd: Extract<Command, { type: 'amend' }>): void {
    const { inst, order } = this.ownedResting(cmd.accountId, cmd.orderId);
    const cfg = inst.config;
    if (inst.halted) throw new Rejection('instrument_halted');
    if (cmd.qty === undefined && cmd.price === undefined) throw new Rejection('invalid_amend');
    const newQty = cmd.qty ?? order.qty;
    const newPrice = cmd.price ?? order.price;
    if (!Number.isSafeInteger(newQty) || newQty <= order.filled || newQty > cfg.maxQty) {
      throw new Rejection('invalid_quantity');
    }
    if (!Number.isSafeInteger(newPrice) || newPrice < 1 || newPrice > cfg.maxPrice) {
      throw new Rejection('invalid_price');
    }
    if (newQty === order.qty && newPrice === order.price) throw new Rejection('invalid_amend');
    const newRemaining = newQty - order.filled;
    const asset = holdAsset(cfg, order.side);
    const current = this.holds.get(order.orderId) ?? 0;

    if (newPrice === order.price && newRemaining < order.remaining) {
      // In-place reduce: keeps priority.
      inst.book.reduce(order.orderId, order.remaining - newRemaining);
      order.qty = newQty;
      this.markLevel(inst.book, order.side, order.price);
      const need = requiredHold(cfg, order.side, order.price, newRemaining);
      if (current > need) {
        this.ledger.release(order.accountId, asset, current - need);
        this.holds.set(order.orderId, need);
      }
      this.pushUpdate(order, order.filled > 0 ? 'partially_filled' : 'open');
      return;
    }

    // Cancel/replace path: validate everything before touching state.
    if (newPrice !== order.price) {
      const band = checkPriceBand(cfg, newPrice, this.reference(inst));
      if (band) throw new Rejection(band);
    }
    const notional = checkNotional(cfg, newPrice, newRemaining);
    if (notional) throw new Rejection(notional);
    const need = requiredHold(cfg, order.side, newPrice, newRemaining);
    if (need > current && this.ledger.get(order.accountId, asset).available < need - current) {
      throw new Rejection('insufficient_funds');
    }
    // The order rests on its own side, so the opposite touch is unaffected by its removal.
    if (order.postOnly && this.crosses(inst.book, order.side, newPrice)) {
      throw new Rejection('post_only_would_cross');
    }
    inst.book.remove(order.orderId);
    this.markLevel(inst.book, order.side, order.price);
    if (need > current) this.ledger.hold(order.accountId, asset, need - current);
    else if (current > need) this.ledger.release(order.accountId, asset, current - need);
    this.holds.set(order.orderId, need);
    this.forgetClientId(order);
    order.price = newPrice;
    order.qty = newQty;
    order.remaining = newRemaining;
    order.prioritySeq = this.seq;
    this.execute(inst, order);
  }

  // ---------------------------------------------------------------- queries

  book(symbol: string, depth = 50) {
    const inst = this.instruments.get(symbol);
    if (!inst) return undefined;
    return {
      symbol,
      seq: this.lastSeq,
      halted: inst.halted,
      lastPrice: inst.lastPrice ?? null,
      bids: inst.book.bids.depth(depth),
      asks: inst.book.asks.depth(depth),
    };
  }

  instrumentList() {
    return [...this.instruments.values()].map((i) => ({
      ...i.config,
      halted: i.halted,
      lastPrice: i.lastPrice ?? null,
      bestBid: i.book.bestBid() ?? null,
      bestAsk: i.book.bestAsk() ?? null,
    }));
  }

  getInstrument(symbol: string): InstrumentConfig | undefined {
    return this.instruments.get(symbol)?.config;
  }

  openOrders(accountId: string): RestingOrder[] {
    const out: RestingOrder[] = [];
    for (const inst of this.instruments.values()) {
      for (const o of inst.book.allOrders()) if (o.accountId === accountId) out.push({ ...o });
    }
    return out.sort((a, b) => a.orderId - b.orderId);
  }

  order(orderId: number): RestingOrder | undefined {
    for (const inst of this.instruments.values()) {
      const o = inst.book.get(orderId);
      if (o) return { ...o };
    }
    return undefined;
  }

  balances(accountId: string) {
    return this.ledger.accountBalances(accountId);
  }

  // ---------------------------------------------------------------- snapshot / hash / invariants

  snapshot(): ExchangeSnapshot {
    const orders: ExchangeSnapshot['orders'] = [];
    const instruments: ExchangeSnapshot['instruments'] = [];
    for (const inst of this.instruments.values()) {
      instruments.push({
        config: { ...inst.config },
        halted: inst.halted,
        lastPrice: inst.lastPrice ?? null,
      });
      for (const o of inst.book.allOrders()) {
        orders.push({ order: { ...o }, hold: this.holds.get(o.orderId) ?? 0 });
      }
    }
    return {
      version: 1,
      lastSeq: this.lastSeq,
      nextTradeId: this.nextTradeId,
      instruments,
      orders,
      ledger: this.ledger.snapshot(),
    };
  }

  static restore(s: ExchangeSnapshot): Exchange {
    if (s.version !== 1) throw new Error(`unsupported snapshot version ${String(s.version)}`);
    const ex = new Exchange(s.instruments.map((i) => i.config));
    for (const i of s.instruments) {
      const st = ex.instruments.get(i.config.symbol)!;
      st.halted = i.halted;
      if (i.lastPrice !== null) st.lastPrice = i.lastPrice;
    }
    for (const { order, hold } of s.orders) {
      const st = ex.instruments.get(order.symbol)!;
      st.book.add({ ...order });
      ex.holds.set(order.orderId, hold);
      let ids = ex.clientIds.get(order.accountId);
      if (!ids) {
        ids = new Map();
        ex.clientIds.set(order.accountId, ids);
      }
      ids.set(order.clientOrderId, order.orderId);
    }
    ex.ledger = Ledger.restore(s.ledger);
    ex.lastSeq = s.lastSeq;
    ex.nextTradeId = s.nextTradeId;
    return ex;
  }

  /** SHA-256 over the canonical snapshot: two replicas agree iff their hashes agree. */
  stateHash(): string {
    return hashSnapshot(this.snapshot());
  }

  /** Throws if any accounting or book invariant is violated. Used by tests and /v1/admin/verify. */
  checkInvariants(): void {
    // 1. book never crossed, level totals consistent
    for (const inst of this.instruments.values()) {
      const bb = inst.book.bestBid();
      const ba = inst.book.bestAsk();
      if (bb !== undefined && ba !== undefined && bb >= ba) {
        throw new Error(`${inst.config.symbol} crossed book ${bb} >= ${ba}`);
      }
      for (const side of [inst.book.bids, inst.book.asks]) {
        for (const lvl of side.iterLevels()) {
          let sum = 0;
          for (const o of lvl.orders()) {
            if (o.remaining <= 0) throw new Error(`order ${o.orderId} resting with remaining ${o.remaining}`);
            if (o.filled + o.remaining !== o.qty) throw new Error(`order ${o.orderId} qty mismatch`);
            sum += o.remaining;
          }
          if (sum !== lvl.totalQty) throw new Error(`level ${lvl.price} total ${lvl.totalQty} != ${sum}`);
        }
      }
    }
    // 2. held balances equal the sum of per-order holds, which cover each order's needs
    const expectedHeld = new Map<string, number>();
    for (const inst of this.instruments.values()) {
      for (const o of inst.book.allOrders()) {
        const h = this.holds.get(o.orderId) ?? 0;
        const need = requiredHold(inst.config, o.side, o.price, o.remaining);
        if (h < need) throw new Error(`order ${o.orderId} under-held ${h} < ${need}`);
        const key = `${o.accountId}\u0000${holdAsset(inst.config, o.side)}`;
        expectedHeld.set(key, (expectedHeld.get(key) ?? 0) + h);
      }
    }
    for (const [acct, asset, , held] of this.ledger.snapshot().balances) {
      const exp = expectedHeld.get(`${acct}\u0000${asset}`) ?? 0;
      if (exp !== held) throw new Error(`${acct}/${asset} held ${held} != order holds ${exp}`);
      expectedHeld.delete(`${acct}\u0000${asset}`);
    }
    for (const [k, v] of expectedHeld) if (v !== 0) throw new Error(`hold ${k}=${v} missing from ledger`);
    // 3. conservation of every asset
    for (const [asset, t] of this.ledger.totals()) {
      if (t.total !== t.external) throw new Error(`${asset} not conserved: ${t.total} != ${t.external}`);
    }
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function hashSnapshot(s: ExchangeSnapshot): string {
  return createHash('sha256').update(canonicalJson(s)).digest('hex');
}

export { LedgerError };
