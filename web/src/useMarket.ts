import { useEffect, useRef, useState } from 'react';
import { streamUrl, type Level, type Side, type Trade } from './api';

type Msg =
  | { type: 'l2_snapshot'; symbol: string; mdSeq: number; bids: Level[]; asks: Level[] }
  | { type: 'l2_update'; symbol: string; mdSeq: number; changes: Array<Level & { side: Side }> }
  | { type: 'trades'; symbol: string; trades: Trade[] }
  | { type: 'instrument_status'; symbol: string; halted: boolean }
  | { type: 'account'; events: Array<{ type: string }> };

export interface MarketView {
  bids: Level[];
  asks: Level[];
  trades: Trade[];
  connected: boolean;
  resyncs: number;
  mdSeq: number;
  halted: boolean;
}

const sorted = (m: Map<number, number>, side: Side): Level[] =>
  [...m]
    .map(([price, qty]) => ({ price, qty }))
    .sort((a, b) => (side === 'buy' ? b.price - a.price : a.price - b.price));

/**
 * Subscribes to one symbol's L2 + trades feed (and the account feed if a token is given).
 * Deltas are applied only when mdSeq is contiguous; on a gap the socket is reopened, which
 * delivers a fresh snapshot. Rendering is throttled to animation frames.
 */
export function useMarket(symbol: string, token: string | undefined, onAccountEvent: () => void): MarketView {
  const [view, setView] = useState<MarketView>({
    bids: [],
    asks: [],
    trades: [],
    connected: false,
    resyncs: 0,
    mdSeq: 0,
    halted: false,
  });
  const accountCb = useRef(onAccountEvent);
  accountCb.current = onAccountEvent;

  useEffect(() => {
    const bids = new Map<number, number>();
    const asks = new Map<number, number>();
    let trades: Trade[] = [];
    let mdSeq = -1;
    let resyncs = 0;
    let halted = false;
    let ws: WebSocket | null = null;
    let frame = 0;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const render = (connected = true) => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setView({
          bids: sorted(bids, 'buy'),
          asks: sorted(asks, 'sell'),
          trades,
          connected,
          resyncs,
          mdSeq,
          halted,
        });
      });
    };

    const open = () => {
      ws = new WebSocket(streamUrl([symbol], token));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as Msg;
        if (msg.type === 'l2_snapshot') {
          bids.clear();
          asks.clear();
          msg.bids.forEach((l) => bids.set(l.price, l.qty));
          msg.asks.forEach((l) => asks.set(l.price, l.qty));
          mdSeq = msg.mdSeq;
        } else if (msg.type === 'l2_update') {
          if (msg.mdSeq !== mdSeq + 1) {
            resyncs++;
            ws?.close(); // onclose reconnects → fresh snapshot
            return;
          }
          for (const c of msg.changes) {
            const m = c.side === 'buy' ? bids : asks;
            if (c.qty === 0) m.delete(c.price);
            else m.set(c.price, c.qty);
          }
          mdSeq = msg.mdSeq;
        } else if (msg.type === 'trades') {
          trades = [...[...msg.trades].reverse(), ...trades].slice(0, 60);
        } else if (msg.type === 'instrument_status') {
          halted = msg.halted;
        } else if (msg.type === 'account') {
          accountCb.current();
        }
        render();
      };
      ws.onclose = () => {
        render(false);
        if (!closed) retry = setTimeout(open, 800);
      };
    };
    open();
    return () => {
      closed = true;
      clearTimeout(retry);
      cancelAnimationFrame(frame);
      ws?.close();
    };
  }, [symbol, token]);

  return view;
}
