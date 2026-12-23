import type { InstrumentConfig } from '../engine/types.js';
import { Exchange, hashSnapshot } from '../exchange/exchange.js';
import type { Journal } from './journal.js';

export interface RecoveryReport {
  fromSnapshot: number | null;
  replayed: number;
  lastSeq: number;
  hash: string;
  ms: number;
}

const PAGE = 5_000;

/** Rebuild exchange state: newest snapshot (hash-verified) + replay of every later command. */
export async function recover(
  journal: Journal,
  instruments: InstrumentConfig[],
  opts: { useSnapshot?: boolean } = {},
): Promise<{ exchange: Exchange; report: RecoveryReport }> {
  const t0 = performance.now();
  let exchange: Exchange;
  let fromSnapshot: number | null = null;
  const snap = opts.useSnapshot === false ? null : await journal.latestSnapshot();
  if (snap) {
    const actual = hashSnapshot(snap.state);
    if (actual !== snap.hash)
      throw new Error(`snapshot ${snap.seq} is corrupt: hash ${actual} != ${snap.hash}`);
    exchange = Exchange.restore(snap.state);
    fromSnapshot = snap.seq;
  } else {
    exchange = new Exchange(instruments);
  }
  let replayed = 0;
  for (;;) {
    const page = await journal.read(exchange.sequence + 1, PAGE);
    if (page.length === 0) break;
    for (const sc of page) exchange.apply(sc);
    replayed += page.length;
  }
  return {
    exchange,
    report: {
      fromSnapshot,
      replayed,
      lastSeq: exchange.sequence,
      hash: exchange.stateHash(),
      ms: Math.round(performance.now() - t0),
    },
  };
}
