/**
 * Core domain types. All prices are integer ticks and all quantities integer lots so the
 * engine never touches floating point. Notional = price * qty is in quote minor units.
 */

export type Side = 'buy' | 'sell';
export type OrderKind = 'limit' | 'market';
export type TimeInForce = 'GTC' | 'IOC' | 'FOK';
/** Self-trade prevention: what to do when an incoming order would match the same account. */
export type StpMode = 'cancel_newest' | 'cancel_oldest' | 'cancel_both';

export type OrderStatus = 'open' | 'partially_filled' | 'filled' | 'cancelled';

export interface InstrumentConfig {
  symbol: string;
  base: string;
  quote: string;
  /** Decimal places used only for display: price ticks / 10^priceDecimals. */
  priceDecimals: number;
  qtyDecimals: number;
  minQty: number;
  maxQty: number;
  maxPrice: number;
  /** Max notional (price*qty) of a single order, in quote minor units. */
  maxNotional: number;
  /** Limit prices must be within +/- this many bps of the reference price. 0 disables. */
  priceBandBps: number;
  /** Market orders execute as IOC limits collared this many bps through the touch. */
  marketCollarBps: number;
  makerFeeBps: number;
  takerFeeBps: number;
  /** Used for price-band checks before the first trade prints. */
  referencePrice?: number;
}

export interface RestingOrder {
  orderId: number;
  clientOrderId: string;
  accountId: string;
  symbol: string;
  side: Side;
  price: number;
  /** Original quantity (after any amend). */
  qty: number;
  remaining: number;
  filled: number;
  tif: TimeInForce;
  postOnly: boolean;
  stp: StpMode;
  /** Sequence of the command that gave the order its current queue position. */
  prioritySeq: number;
  createdSeq: number;
}

export type Command =
  | { type: 'deposit'; accountId: string; asset: string; amount: number }
  | { type: 'withdraw'; accountId: string; asset: string; amount: number }
  | {
      type: 'place';
      accountId: string;
      clientOrderId: string;
      symbol: string;
      side: Side;
      kind: OrderKind;
      price?: number;
      qty: number;
      tif: TimeInForce;
      postOnly: boolean;
      stp: StpMode;
    }
  | { type: 'cancel'; accountId: string; orderId: number }
  | { type: 'amend'; accountId: string; orderId: number; qty?: number; price?: number }
  | { type: 'cancel_all'; accountId: string; symbol?: string }
  | { type: 'halt'; symbol: string }
  | { type: 'resume'; symbol: string };

/** A command after the sequencer stamped it. Only these are journaled and replayed. */
export interface SequencedCommand {
  seq: number;
  /** Wall-clock ms assigned by the sequencer; replay uses this value, never the clock. */
  ts: number;
  command: Command;
}

export type RejectReason =
  | 'unknown_instrument'
  | 'instrument_halted'
  | 'invalid_quantity'
  | 'invalid_price'
  | 'price_band'
  | 'max_notional'
  | 'insufficient_funds'
  | 'post_only_would_cross'
  | 'fok_not_fillable'
  | 'no_liquidity'
  | 'duplicate_client_order_id'
  | 'unknown_order'
  | 'not_owner'
  | 'invalid_amend'
  | 'invalid_amount';

export type CancelReason = 'user' | 'ioc_remainder' | 'self_trade' | 'amend_failed';

export type ExchangeEvent =
  | { type: 'order_accepted'; seq: number; order: RestingOrder }
  | {
      type: 'order_rejected';
      seq: number;
      accountId: string;
      clientOrderId?: string;
      orderId?: number;
      reason: RejectReason;
    }
  | {
      type: 'order_updated';
      seq: number;
      orderId: number;
      accountId: string;
      symbol: string;
      status: OrderStatus;
      filled: number;
      remaining: number;
      price: number;
      reason?: CancelReason;
    }
  | {
      type: 'trade';
      seq: number;
      tradeId: number;
      symbol: string;
      price: number;
      qty: number;
      aggressor: Side;
      makerOrderId: number;
      takerOrderId: number;
      makerAccountId: string;
      takerAccountId: string;
      makerFee: number;
      takerFee: number;
      ts: number;
    }
  | { type: 'book_delta'; seq: number; symbol: string; side: Side; price: number; qty: number }
  | { type: 'balance'; seq: number; accountId: string; asset: string; available: number; held: number }
  | { type: 'instrument_status'; seq: number; symbol: string; halted: boolean }
  | { type: 'command_rejected'; seq: number; reason: RejectReason; accountId?: string };
