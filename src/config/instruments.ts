import type { InstrumentConfig } from '../engine/types.js';

/**
 * Units: price ticks are 10^-priceDecimals quote per 1 base; quantity lots are
 * 10^-qtyDecimals base. A quote balance is therefore in units of
 * 10^-(priceDecimals + qtyDecimals) quote, and every instrument sharing a quote asset must
 * agree on that scale (checked by assetScales).
 */
export const DEFAULT_INSTRUMENTS: InstrumentConfig[] = [
  {
    symbol: 'BTC-USD',
    base: 'BTC',
    quote: 'USD',
    priceDecimals: 2,
    qtyDecimals: 4,
    minQty: 1, // 0.0001 BTC
    maxQty: 1_000_000, // 100 BTC
    maxPrice: 100_000_000, // $1,000,000.00
    maxNotional: 5_000_000_000_000, // $5M per order (USD unit = 10^-6)
    priceBandBps: 1_000, // +/-10% of last trade
    marketCollarBps: 200, // market orders sweep at most 2% through the touch
    makerFeeBps: 2,
    takerFeeBps: 5,
    referencePrice: 9_500_000, // $95,000.00
  },
  {
    symbol: 'ETH-USD',
    base: 'ETH',
    quote: 'USD',
    priceDecimals: 2,
    qtyDecimals: 4,
    minQty: 10, // 0.001 ETH
    maxQty: 10_000_000, // 1,000 ETH
    maxPrice: 10_000_000, // $100,000.00
    maxNotional: 5_000_000_000_000,
    priceBandBps: 1_000,
    marketCollarBps: 200,
    makerFeeBps: 2,
    takerFeeBps: 5,
    referencePrice: 340_000, // $3,400.00
  },
];

/** Decimal places of each asset's balance unit, derived from instrument configs. */
export function assetScales(instruments: InstrumentConfig[]): Record<string, number> {
  const scales: Record<string, number> = {};
  const set = (asset: string, scale: number, symbol: string) => {
    if (scales[asset] !== undefined && scales[asset] !== scale) {
      throw new Error(`${symbol}: asset ${asset} scale ${scale} conflicts with ${scales[asset]}`);
    }
    scales[asset] = scale;
  };
  for (const i of instruments) {
    set(i.base, i.qtyDecimals, i.symbol);
    set(i.quote, i.priceDecimals + i.qtyDecimals, i.symbol);
  }
  return scales;
}
