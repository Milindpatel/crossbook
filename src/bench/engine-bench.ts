/**
 * Engine micro-benchmark: applies a synthetic stream of limit orders, cancels and marketable
 * orders around a moving mid directly to the state machine (no I/O) and reports throughput
 * and per-command latency percentiles.
 *
 *   npm run bench            # 200k commands
 *   BENCH_N=1000000 npm run bench
 */
import { DEFAULT_INSTRUMENTS } from '../config/instruments.js';
import type { Command } from '../engine/types.js';
import { Exchange } from '../exchange/exchange.js';
import { rng } from '../sim/simulator.js';

const N = Number(process.env.BENCH_N ?? 200_000);
const rand = rng(1);
const ex = new Exchange(DEFAULT_INSTRUMENTS);
let seq = 0;
const apply = (command: Command) => ex.apply({ seq: ++seq, ts: seq, command });

const accounts = Array.from({ length: 50 }, (_, i) => `bench-${i}`);
for (const a of accounts) {
  apply({ type: 'deposit', accountId: a, asset: 'USD', amount: 10 ** 13 });
  apply({ type: 'deposit', accountId: a, asset: 'BTC', amount: 10 ** 10 });
}

const live: number[] = [];
let mid = 9_500_000;
const lat = new Float64Array(N);
let trades = 0;
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  mid += Math.round((rand() - 0.5) * 200);
  const r = rand();
  const accountId = accounts[Math.floor(rand() * accounts.length)]!;
  let cmd: Command;
  if (r < 0.3 && live.length > 0) {
    const idx = Math.floor(rand() * live.length);
    const orderId = live[idx]!;
    live[idx] = live[live.length - 1]!;
    live.pop();
    const o = ex.order(orderId);
    cmd = { type: 'cancel', accountId: o?.accountId ?? accountId, orderId };
  } else {
    const side = rand() < 0.5 ? 'buy' : 'sell';
    const aggressive = r > 0.9;
    const offset = Math.floor(rand() * 40) * 95 + (aggressive ? -300 : 95);
    const price = side === 'buy' ? mid - offset : mid + offset;
    cmd = {
      type: 'place',
      accountId,
      clientOrderId: `b${i}`,
      symbol: 'BTC-USD',
      side,
      kind: 'limit',
      price,
      qty: 1 + Math.floor(rand() * 5_000),
      tif: aggressive ? 'IOC' : 'GTC',
      postOnly: false,
      stp: 'cancel_oldest',
    };
  }
  const s = performance.now();
  const events = apply(cmd);
  lat[i] = performance.now() - s;
  for (const e of events) {
    if (e.type === 'trade') trades++;
    if (
      e.type === 'order_updated' &&
      (e.status === 'open' || e.status === 'partially_filled') &&
      e.orderId === seq &&
      cmd.type === 'place'
    ) {
      live.push(e.orderId);
    }
  }
}
const elapsed = performance.now() - t0;
const sorted = Array.from(lat).sort((a, b) => a - b);
const pct = (p: number) =>
  (sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! * 1000).toFixed(1);
ex.checkInvariants();
console.log(
  JSON.stringify(
    {
      commands: N,
      trades,
      restingOrdersTracked: live.length,
      seconds: +(elapsed / 1000).toFixed(2),
      commandsPerSec: Math.round(N / (elapsed / 1000)),
      latencyMicros: { p50: pct(50), p99: pct(99), p999: pct(99.9) },
    },
    null,
    2,
  ),
);
