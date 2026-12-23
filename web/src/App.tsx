import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  type Balances,
  type Instrument,
  type Level,
  type OpenOrder,
  type Session,
  type Side,
} from './api';
import { fmt, time, toUnits } from './format';
import { useMarket } from './useMarket';

const DEPTH = 14;

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem('crossbook.session');
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function saveSession(s: Session): void {
  try {
    localStorage.setItem('crossbook.session', JSON.stringify(s));
  } catch {
    /* storage unavailable: session lives for this tab only */
  }
}

export function App() {
  const [instruments, setInstruments] = useState<Instrument[]>([]);
  const [scales, setScales] = useState<Record<string, number>>({});
  const [symbol, setSymbol] = useState('BTC-USD');
  const [session, setSession] = useState<Session | null>(loadSession);
  const [balances, setBalances] = useState<Balances>({});
  const [orders, setOrders] = useState<OpenOrder[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .instruments()
      .then((r) => {
        setInstruments(r.instruments);
        setScales(r.assetScales);
      })
      .catch(() => setError('Could not reach the exchange. Is the server running on port 8080?'));
  }, []);

  const refreshAccount = useCallback(async () => {
    if (!session) return;
    try {
      const [b, o] = await Promise.all([api.balances(session.token), api.openOrders(session.token)]);
      setBalances(b.balances);
      setOrders(o.orders);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setSession(null);
    }
  }, [session]);

  useEffect(() => {
    void refreshAccount();
  }, [refreshAccount]);

  const market = useMarket(symbol, session?.token, () => void refreshAccount());
  const inst = instruments.find((i) => i.symbol === symbol);

  async function openAccount() {
    try {
      const s = await api.createAccount();
      saveSession(s);
      setSession(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="shell">
      <header className="top">
        <h1 className="brand">crossbook</h1>
        <nav className="symbols" aria-label="Instrument">
          {instruments.map((i) => (
            <button
              key={i.symbol}
              className="symbol"
              aria-pressed={i.symbol === symbol}
              onClick={() => setSymbol(i.symbol)}
            >
              {i.symbol}
            </button>
          ))}
        </nav>
        <p className="feed" data-live={market.connected}>
          {market.connected ? `Live, update ${market.mdSeq}` : 'Reconnecting'}
          {market.resyncs > 0 && `, ${market.resyncs} resync${market.resyncs > 1 ? 's' : ''}`}
        </p>
      </header>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {inst && (
        <main className="grid">
          <Ladder
            inst={inst}
            bids={market.bids}
            asks={market.asks}
            last={market.trades[0]?.price ?? inst.lastPrice}
            halted={market.halted}
          />
          <Tape inst={inst} trades={market.trades} />
          <aside className="side">
            {session ? (
              <>
                <Ticket
                  inst={inst}
                  token={session.token}
                  bestBid={market.bids[0]?.price}
                  bestAsk={market.asks[0]?.price}
                  onDone={refreshAccount}
                />
                <Wallet balances={balances} scales={scales} accountId={session.accountId} />
                <Orders inst={instruments} orders={orders} token={session.token} onDone={refreshAccount} />
              </>
            ) : (
              <section className="panel welcome">
                <h2>Trade against the simulated market</h2>
                <p>
                  A demo account starts with $1,000,000 and 100 of each coin. Orders go through the same
                  sequencer, journal and matching engine as any API client.
                </p>
                <button className="primary" onClick={openAccount}>
                  Open a demo account
                </button>
              </section>
            )}
          </aside>
        </main>
      )}
    </div>
  );
}

function Ladder(props: {
  inst: Instrument;
  bids: Level[];
  asks: Level[];
  last: number | null | undefined;
  halted: boolean;
}) {
  const { inst, bids, asks } = props;
  const topAsks = asks.slice(0, DEPTH);
  const topBids = bids.slice(0, DEPTH);
  // cumulative depth from the touch outwards, so bars show how much size sits within reach
  const cum = (levels: Level[]) =>
    levels.reduce<number[]>((acc, l, i) => [...acc, (acc[i - 1] ?? 0) + l.qty], []);
  const ca = cum(topAsks);
  const cb = cum(topBids);
  const max = Math.max(ca.at(-1) ?? 0, cb.at(-1) ?? 0, 1);
  const spread = topAsks[0] && topBids[0] ? topAsks[0].price - topBids[0].price : null;
  const px = (p: number) => fmt(p, inst.priceDecimals);
  const qty = (q: number) => fmt(q, inst.qtyDecimals);

  return (
    <section className="panel ladder" aria-label={`${inst.symbol} order book`}>
      <div className="ladder-head">
        <span>Price ({inst.quote})</span>
        <span>Size ({inst.base})</span>
        <span>Total</span>
      </div>
      <ol className="levels asks">
        {topAsks
          .map((l, i) => (
            <li key={l.price} style={{ '--depth': ca[i]! / max } as React.CSSProperties}>
              <span className="p">{px(l.price)}</span>
              <span>{qty(l.qty)}</span>
              <span className="t">{qty(ca[i]!)}</span>
            </li>
          ))
          .reverse()}
      </ol>
      <div className="touch" data-halted={props.halted}>
        <strong>{props.last != null ? px(props.last) : '—'}</strong>
        <span>
          {props.halted ? 'Trading halted' : spread !== null ? `spread ${px(spread)}` : 'One-sided book'}
        </span>
      </div>
      <ol className="levels bids">
        {topBids.map((l, i) => (
          <li key={l.price} style={{ '--depth': cb[i]! / max } as React.CSSProperties}>
            <span className="p">{px(l.price)}</span>
            <span>{qty(l.qty)}</span>
            <span className="t">{qty(cb[i]!)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Tape({
  inst,
  trades,
}: {
  inst: Instrument;
  trades: { tradeId: number; price: number; qty: number; aggressor: Side; ts: number }[];
}) {
  return (
    <section className="panel tape" aria-label="Recent trades">
      <h2>Trades</h2>
      {trades.length === 0 ? (
        <p className="quiet">No trades yet. The first match will print here.</p>
      ) : (
        <table>
          <tbody>
            {trades.map((t) => (
              <tr key={t.tradeId} className={t.aggressor}>
                <td className="p">{fmt(t.price, inst.priceDecimals)}</td>
                <td>{fmt(t.qty, inst.qtyDecimals)}</td>
                <td className="quiet">{time(t.ts)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Ticket(props: {
  inst: Instrument;
  token: string;
  bestBid?: number;
  bestAsk?: number;
  onDone: () => void;
}) {
  const { inst } = props;
  const [side, setSide] = useState<Side>('buy');
  const [kind, setKind] = useState<'limit' | 'market'>('limit');
  const [price, setPrice] = useState('');
  const [qty, setQty] = useState('0.1');
  const [postOnly, setPostOnly] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  // prefill the price from the touch when switching instrument or side
  useEffect(() => {
    const touch = side === 'buy' ? props.bestBid : props.bestAsk;
    if (touch) setPrice(fmt(touch, inst.priceDecimals).replace(/,/g, ''));
    // deliberately keyed on instrument and side only, not on every tick of the touch
  }, [inst.symbol, side]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = toUnits(qty, inst.qtyDecimals);
    const p = kind === 'limit' ? toUnits(price.replace(/,/g, ''), inst.priceDecimals) : undefined;
    if (!q)
      return setStatus({
        ok: false,
        text: `Enter a size in ${inst.base}, up to ${inst.qtyDecimals} decimals.`,
      });
    if (kind === 'limit' && !p) return setStatus({ ok: false, text: `Enter a price in ${inst.quote}.` });
    try {
      const r = await api.place(props.token, {
        symbol: inst.symbol,
        side,
        kind,
        qty: q,
        ...(p ? { price: p } : {}),
        ...(kind === 'limit' && postOnly ? { postOnly: true } : {}),
      });
      const filled = fmt(r.order.filled, inst.qtyDecimals);
      setStatus({
        ok: true,
        text: `Order ${r.order.orderId} ${r.order.status.replace('_', ' ')}, ${filled} ${inst.base} filled.`,
      });
      props.onDone();
    } catch (err) {
      setStatus({ ok: false, text: `Order rejected: ${(err as Error).message.replace(/_/g, ' ')}.` });
    }
  }

  return (
    <form className="panel ticket" onSubmit={submit} data-side={side}>
      <div className="seg" role="radiogroup" aria-label="Side">
        {(['buy', 'sell'] as const).map((s) => (
          <button
            type="button"
            key={s}
            role="radio"
            aria-checked={side === s}
            className={s}
            onClick={() => setSide(s)}
          >
            {s === 'buy' ? 'Buy' : 'Sell'} {inst.base}
          </button>
        ))}
      </div>
      <div className="seg small" role="radiogroup" aria-label="Order type">
        {(['limit', 'market'] as const).map((k) => (
          <button type="button" key={k} role="radio" aria-checked={kind === k} onClick={() => setKind(k)}>
            {k === 'limit' ? 'Limit' : 'Market'}
          </button>
        ))}
      </div>
      {kind === 'limit' && (
        <label>
          Price ({inst.quote})
          <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </label>
      )}
      <label>
        Size ({inst.base})
        <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
      </label>
      {kind === 'limit' && (
        <label className="check">
          <input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} />
          Post only (reject if it would trade immediately)
        </label>
      )}
      {kind === 'market' && (
        <p className="quiet">Fills immediately, at most 2% through the best price. Any rest is cancelled.</p>
      )}
      <button type="submit" className={`primary ${side}`}>
        {side === 'buy' ? 'Buy' : 'Sell'} {inst.base}
      </button>
      {status && (
        <p className={status.ok ? 'quiet' : 'error'} role="status">
          {status.text}
        </p>
      )}
    </form>
  );
}

function Wallet({
  balances,
  scales,
  accountId,
}: {
  balances: Balances;
  scales: Record<string, number>;
  accountId: string;
}) {
  return (
    <section className="panel wallet">
      <h2>Balances</h2>
      <p className="quiet acct">{accountId}</p>
      <table>
        <thead>
          <tr>
            <th>Asset</th>
            <th>Available</th>
            <th>In orders</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(balances).map(([asset, b]) => {
            const s = scales[asset] ?? 0;
            const shown = asset === 'USD' ? 2 : 4;
            return (
              <tr key={asset}>
                <td>{asset}</td>
                <td>{fmt(b.available, s, shown)}</td>
                <td className="quiet">{fmt(b.held, s, shown)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function Orders(props: { inst: Instrument[]; orders: OpenOrder[]; token: string; onDone: () => void }) {
  const bySymbol = useMemo(() => new Map(props.inst.map((i) => [i.symbol, i])), [props.inst]);
  return (
    <section className="panel orders">
      <h2>Open orders</h2>
      {props.orders.length === 0 ? (
        <p className="quiet">Resting limit orders show up here until they fill or you cancel them.</p>
      ) : (
        <table>
          <tbody>
            {props.orders.map((o) => {
              const i = bySymbol.get(o.symbol)!;
              return (
                <tr key={o.orderId}>
                  <td className={o.side}>{o.side === 'buy' ? 'Buy' : 'Sell'}</td>
                  <td>
                    {fmt(o.remaining, i.qtyDecimals)} {i.base}
                  </td>
                  <td>@ {fmt(o.price, i.priceDecimals)}</td>
                  <td>
                    <button
                      className="link"
                      onClick={async () => {
                        await api.cancel(props.token, o.orderId).catch(() => undefined);
                        props.onDone();
                      }}
                    >
                      Cancel
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
