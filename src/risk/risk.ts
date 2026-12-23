import type { InstrumentConfig, OrderKind, RejectReason, Side, TimeInForce } from '../engine/types.js';

/** Fee charged on a fill: floor(notional * bps / 10_000). Integer-only. */
export function feeFor(notional: number, bps: number): number {
  return Math.floor((notional * bps) / 10_000);
}

/** Worst-case fee reserved up front: ceil so holds always cover the actual floor fee. */
export function feeHold(notional: number, bps: number): number {
  return Math.ceil((notional * bps) / 10_000);
}

export function maxFeeBps(inst: InstrumentConfig): number {
  return Math.max(inst.makerFeeBps, inst.takerFeeBps);
}

/**
 * Amount that must be held for `remaining` lots of an order at limit `price`.
 * Buys reserve quote (notional + worst-case fee); sells reserve base lots.
 */
export function requiredHold(inst: InstrumentConfig, side: Side, price: number, remaining: number): number {
  if (side === 'sell') return remaining;
  const notional = price * remaining;
  return notional + feeHold(notional, maxFeeBps(inst));
}

export function holdAsset(inst: InstrumentConfig, side: Side): string {
  return side === 'buy' ? inst.quote : inst.base;
}

export interface OrderShape {
  kind: OrderKind;
  price?: number;
  qty: number;
  tif: TimeInForce;
  postOnly: boolean;
}

/** Static checks that need only the instrument config. */
export function checkShape(inst: InstrumentConfig, o: OrderShape): RejectReason | null {
  if (!Number.isSafeInteger(o.qty) || o.qty < inst.minQty || o.qty > inst.maxQty) return 'invalid_quantity';
  if (o.kind === 'limit') {
    if (o.price === undefined || !Number.isSafeInteger(o.price) || o.price < 1 || o.price > inst.maxPrice) {
      return 'invalid_price';
    }
  } else {
    if (o.price !== undefined) return 'invalid_price';
    if (o.postOnly || o.tif === 'GTC') return 'invalid_price';
  }
  if (o.postOnly && o.tif !== 'GTC') return 'invalid_price';
  return null;
}

/** Limit price must sit within +/- priceBandBps of the reference (last trade or configured). */
export function checkPriceBand(inst: InstrumentConfig, price: number, reference: number | undefined) {
  if (!inst.priceBandBps || reference === undefined) return null;
  if (Math.abs(price - reference) * 10_000 > reference * inst.priceBandBps) return 'price_band' as const;
  return null;
}

export function checkNotional(inst: InstrumentConfig, price: number, qty: number) {
  return price * qty > inst.maxNotional ? ('max_notional' as const) : null;
}

/**
 * Market orders run as IOC limits at a protection price `marketCollarBps` through the touch,
 * so a thin book can never fill a market order at an absurd price.
 */
export function marketCollar(inst: InstrumentConfig, side: Side, touch: number): number {
  const width = Math.ceil((touch * inst.marketCollarBps) / 10_000);
  return side === 'buy' ? Math.min(inst.maxPrice, touch + width) : Math.max(1, touch - width);
}

/** Validates an instrument config so bad configs fail at boot, not mid-match. */
export function validateInstrument(inst: InstrumentConfig): void {
  const ints: Array<keyof InstrumentConfig> = [
    'minQty',
    'maxQty',
    'maxPrice',
    'maxNotional',
    'priceBandBps',
    'marketCollarBps',
    'makerFeeBps',
    'takerFeeBps',
  ];
  for (const k of ints) {
    const v = inst[k];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
      throw new Error(`${inst.symbol}.${k} invalid`);
  }
  if (inst.minQty < 1 || inst.maxQty < inst.minQty) throw new Error(`${inst.symbol} qty range invalid`);
  // Guarantee every notional + fee fits in a safe integer.
  if (inst.maxPrice * inst.maxQty * (1 + maxFeeBps(inst) / 10_000) >= Number.MAX_SAFE_INTEGER) {
    throw new Error(`${inst.symbol} maxPrice*maxQty overflows safe integer range`);
  }
  if (inst.base === inst.quote) throw new Error(`${inst.symbol} base and quote must differ`);
}
