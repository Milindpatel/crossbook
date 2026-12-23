export type Side = 'buy' | 'sell';

export interface Instrument {
  symbol: string;
  base: string;
  quote: string;
  priceDecimals: number;
  qtyDecimals: number;
  minQty: number;
  halted: boolean;
  lastPrice: number | null;
}

export interface Level {
  price: number;
  qty: number;
}

export interface Trade {
  tradeId: number;
  price: number;
  qty: number;
  aggressor: Side;
  ts: number;
}

export interface OpenOrder {
  orderId: number;
  symbol: string;
  side: Side;
  price: number;
  qty: number;
  remaining: number;
  filled: number;
}

export type Balances = Record<string, { available: number; held: number }>;

export interface Session {
  accountId: string;
  token: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body) headers['content-type'] = 'application/json';
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const res = await fetch(path, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    issues?: Array<{ message: string }>;
  };
  if (!res.ok)
    throw new ApiError(res.status, body.issues?.[0]?.message ?? body.error ?? `HTTP ${res.status}`);
  return body as T;
}

export const api = {
  instruments: () =>
    call<{ instruments: Instrument[]; assetScales: Record<string, number> }>('/v1/instruments'),
  createAccount: () =>
    call<Session>('/v1/dev/accounts', { method: 'POST', body: JSON.stringify({ name: 'web' }) }),
  balances: (token: string) => call<{ balances: Balances }>('/v1/balances', { token }),
  openOrders: (token: string) => call<{ orders: OpenOrder[] }>('/v1/orders', { token }),
  place: (token: string, body: object) =>
    call<{ order: { orderId: number; status: string; filled: number } }>('/v1/orders', {
      method: 'POST',
      token,
      body: JSON.stringify(body),
    }),
  cancel: (token: string, id: number) => call(`/v1/orders/${id}`, { method: 'DELETE', token }),
};

export function streamUrl(symbols: string[], token?: string): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = new URLSearchParams({ symbols: symbols.join(',') });
  if (token) q.set('token', token);
  return `${proto}://${location.host}/v1/stream?${q}`;
}
