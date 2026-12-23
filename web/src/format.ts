export function fmt(units: number, decimals: number, shown = decimals): string {
  return (units / 10 ** decimals).toLocaleString('en-US', {
    minimumFractionDigits: shown,
    maximumFractionDigits: shown,
  });
}

/** Parse a decimal string into integer minor units; null if it doesn't fit the scale. */
export function toUnits(text: string, decimals: number): number | null {
  if (!/^\d+(\.\d+)?$/.test(text.trim())) return null;
  const v = Math.round(Number(text) * 10 ** decimals);
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

export function time(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}
