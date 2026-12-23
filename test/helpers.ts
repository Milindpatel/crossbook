import { Exchange } from '../src/exchange/exchange.js';
import type { Command, ExchangeEvent, InstrumentConfig, Side } from '../src/engine/types.js';

export const BTC: InstrumentConfig = {
  symbol: 'BTC-USD',
  base: 'BTC',
  quote: 'USD',
  priceDecimals: 2,
  qtyDecimals: 4,
  minQty: 1,
  maxQty: 1_000_000,
  maxPrice: 10_000_000,
  maxNotional: 1_000_000_000_000,
  priceBandBps: 0,
  marketCollarBps: 500,
  makerFeeBps: 0,
  takerFeeBps: 0,
};

/** Drives an Exchange with auto-incrementing sequence numbers and a fake clock. */
export class Harness {
  seq = 0;
  readonly log: Array<{ seq: number; ts: number; command: Command }> = [];
  constructor(public ex: Exchange = new Exchange([BTC])) {}

  run(command: Command): ExchangeEvent[] {
    const sc = { seq: ++this.seq, ts: 1_700_000_000_000 + this.seq, command };
    this.log.push(sc);
    return this.ex.apply(sc);
  }

  fund(accountId: string, usd = 1_000_000_000, btc = 1_000_000): void {
    this.run({ type: 'deposit', accountId, asset: 'USD', amount: usd });
    this.run({ type: 'deposit', accountId, asset: 'BTC', amount: btc });
  }

  limit(
    accountId: string,
    side: Side,
    price: number,
    qty: number,
    extra: Partial<Extract<Command, { type: 'place' }>> = {},
  ) {
    const events = this.run({
      type: 'place',
      accountId,
      clientOrderId: `c${this.seq + 1}`,
      symbol: 'BTC-USD',
      side,
      kind: 'limit',
      price,
      qty,
      tif: 'GTC',
      postOnly: false,
      stp: 'cancel_newest',
      ...extra,
    });
    return { orderId: this.seq, events };
  }

  market(accountId: string, side: Side, qty: number, tif: 'IOC' | 'FOK' = 'IOC') {
    const events = this.run({
      type: 'place',
      accountId,
      clientOrderId: `c${this.seq + 1}`,
      symbol: 'BTC-USD',
      side,
      kind: 'market',
      qty,
      tif,
      postOnly: false,
      stp: 'cancel_newest',
    });
    return { orderId: this.seq, events };
  }
}

export function ofType<T extends ExchangeEvent['type']>(events: ExchangeEvent[], type: T) {
  return events.filter((e): e is Extract<ExchangeEvent, { type: T }> => e.type === type);
}
