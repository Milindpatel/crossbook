import type { ExchangeEvent, Side } from '../engine/types.js';
import type { Exchange } from '../exchange/exchange.js';

export interface Subscriber {
  send(msg: StreamMessage): void;
}

export interface PublicTrade {
  tradeId: number;
  symbol: string;
  price: number;
  qty: number;
  aggressor: Side;
  ts: number;
  seq: number;
}

export type StreamMessage =
  | {
      type: 'l2_snapshot';
      symbol: string;
      mdSeq: number;
      seq: number;
      bids: Array<{ price: number; qty: number; orders: number }>;
      asks: Array<{ price: number; qty: number; orders: number }>;
    }
  | {
      type: 'l2_update';
      symbol: string;
      /** Contiguous per symbol: a client that sees mdSeq != last+1 must resubscribe. */
      mdSeq: number;
      seq: number;
      changes: Array<{ side: Side; price: number; qty: number }>;
    }
  | { type: 'trades'; symbol: string; trades: PublicTrade[] }
  | { type: 'instrument_status'; symbol: string; halted: boolean }
  | { type: 'account'; accountId: string; events: ExchangeEvent[] }
  | { type: 'error'; message: string };

interface Sub {
  subscriber: Subscriber;
  symbols: Set<string>;
  accountId?: string;
}

const TAPE_SIZE = 200;

/**
 * Turns engine events into a public market-data feed (L2 snapshot + sequenced deltas,
 * trades) and private per-account feeds. Node is single-threaded and the sequencer calls
 * `publish` synchronously right after `apply`, so a snapshot taken in `subscribe` can never
 * miss or double-count a delta.
 */
export class MarketDataHub {
  private readonly subs = new Set<Sub>();
  private readonly mdSeq = new Map<string, number>();
  private readonly tapes = new Map<string, PublicTrade[]>();

  constructor(private readonly exchange: Exchange) {}

  subscribe(subscriber: Subscriber, symbols: string[], accountId?: string): () => void {
    const sub: Sub = { subscriber, symbols: new Set(symbols), ...(accountId ? { accountId } : {}) };
    this.subs.add(sub);
    for (const symbol of sub.symbols) {
      const book = this.exchange.book(symbol, 200);
      if (!book) {
        subscriber.send({ type: 'error', message: `unknown symbol ${symbol}` });
        continue;
      }
      subscriber.send({
        type: 'l2_snapshot',
        symbol,
        mdSeq: this.mdSeq.get(symbol) ?? 0,
        seq: book.seq,
        bids: book.bids,
        asks: book.asks,
      });
      const tape = this.tapes.get(symbol);
      if (tape?.length) subscriber.send({ type: 'trades', symbol, trades: tape.slice(-50) });
    }
    return () => this.subs.delete(sub);
  }

  get subscriberCount(): number {
    return this.subs.size;
  }

  recentTrades(symbol: string, limit = 50): PublicTrade[] {
    return (this.tapes.get(symbol) ?? []).slice(-limit).reverse();
  }

  publish(events: ExchangeEvent[]): void {
    if (events.length === 0) return;
    const changes = new Map<string, Array<{ side: Side; price: number; qty: number }>>();
    const trades = new Map<string, PublicTrade[]>();
    const byAccount = new Map<string, ExchangeEvent[]>();
    const status: Array<{ symbol: string; halted: boolean }> = [];
    const seq = events[0]!.seq;

    const addAccount = (acct: string, e: ExchangeEvent) => {
      const list = byAccount.get(acct) ?? [];
      list.push(e);
      byAccount.set(acct, list);
    };

    for (const e of events) {
      switch (e.type) {
        case 'book_delta': {
          const list = changes.get(e.symbol) ?? [];
          list.push({ side: e.side, price: e.price, qty: e.qty });
          changes.set(e.symbol, list);
          break;
        }
        case 'trade': {
          const t: PublicTrade = {
            tradeId: e.tradeId,
            symbol: e.symbol,
            price: e.price,
            qty: e.qty,
            aggressor: e.aggressor,
            ts: e.ts,
            seq: e.seq,
          };
          const list = trades.get(e.symbol) ?? [];
          list.push(t);
          trades.set(e.symbol, list);
          addAccount(e.makerAccountId, e);
          if (e.takerAccountId !== e.makerAccountId) addAccount(e.takerAccountId, e);
          break;
        }
        case 'order_accepted':
          addAccount(e.order.accountId, e);
          break;
        case 'order_rejected':
        case 'order_updated':
        case 'balance':
          addAccount(e.accountId, e);
          break;
        case 'command_rejected':
          if (e.accountId) addAccount(e.accountId, e);
          break;
        case 'instrument_status':
          status.push({ symbol: e.symbol, halted: e.halted });
          break;
      }
    }

    for (const [symbol, list] of trades) {
      const tape = this.tapes.get(symbol) ?? [];
      tape.push(...list);
      if (tape.length > TAPE_SIZE) tape.splice(0, tape.length - TAPE_SIZE);
      this.tapes.set(symbol, tape);
    }
    const updates = new Map<string, StreamMessage>();
    for (const [symbol, list] of changes) {
      const next = (this.mdSeq.get(symbol) ?? 0) + 1;
      this.mdSeq.set(symbol, next);
      updates.set(symbol, { type: 'l2_update', symbol, mdSeq: next, seq, changes: list });
    }

    for (const sub of this.subs) {
      try {
        for (const s of status)
          if (sub.symbols.has(s.symbol)) sub.subscriber.send({ type: 'instrument_status', ...s });
        for (const [symbol, msg] of updates) if (sub.symbols.has(symbol)) sub.subscriber.send(msg);
        for (const [symbol, list] of trades) {
          if (sub.symbols.has(symbol)) sub.subscriber.send({ type: 'trades', symbol, trades: list });
        }
        if (sub.accountId) {
          const mine = byAccount.get(sub.accountId);
          if (mine) sub.subscriber.send({ type: 'account', accountId: sub.accountId, events: mine });
        }
      } catch {
        // a broken subscriber must never affect the sequencer
        this.subs.delete(sub);
      }
    }
  }
}
