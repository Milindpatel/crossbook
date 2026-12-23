import type { Command, InstrumentConfig } from '../engine/types.js';
import type { Exchange } from '../exchange/exchange.js';
import type { Sequencer } from '../sequencer/sequencer.js';

/** Small seeded PRNG (mulberry32) so a demo run is reproducible given a seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface BotState {
  mid: number;
}

/**
 * Generates realistic-looking flow so the dashboard is alive: two market makers quote a
 * ladder around a random-walk fair value and periodically requote, while takers send market
 * and marketable IOC orders. Everything goes through the public sequencer path, exactly like
 * API traffic, so the simulator also acts as a continuous soak test of the invariants.
 */
export class Simulator {
  private timer: NodeJS.Timeout | null = null;
  private readonly rand: () => number;
  private readonly state = new Map<string, BotState>();
  private tick = 0;
  private funded = false;

  constructor(
    private readonly exchange: Exchange,
    private readonly sequencer: Sequencer,
    private readonly opts: { intervalMs: number; seed?: number; onError?: (e: unknown) => void },
  ) {
    this.rand = rng(opts.seed ?? 42);
  }

  async start(): Promise<void> {
    await this.fund();
    this.timer = setInterval(() => {
      this.step().catch((e) => this.opts.onError?.(e));
    }, this.opts.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private instruments(): InstrumentConfig[] {
    return this.exchange.instrumentList();
  }

  private async fund(): Promise<void> {
    if (this.funded) return;
    this.funded = true;
    for (const bot of ['sim-mm-1', 'sim-mm-2', 'sim-taker-1', 'sim-taker-2']) {
      const bal = this.exchange.balances(bot);
      if (Object.keys(bal).length > 0) continue; // already funded in a previous run (recovered state)
      for (const inst of this.instruments()) {
        // ample inventory of both sides, in minor units
        await this.sequencer.submit({
          type: 'deposit',
          accountId: bot,
          asset: inst.base,
          amount: 10_000 * 10 ** inst.qtyDecimals,
        });
      }
      await this.sequencer.submit({
        type: 'deposit',
        accountId: bot,
        asset: 'USD',
        amount: 500_000_000 * 10 ** 6,
      });
    }
  }

  async step(): Promise<void> {
    this.tick++;
    const cmds: Command[] = [];
    for (const inst of this.instruments()) {
      const st = this.fairValue(inst);
      // fair value: random walk with mean reversion toward the last trade
      const last = this.exchange.book(inst.symbol)?.lastPrice ?? st.mid;
      st.mid = Math.max(
        1,
        Math.round(st.mid + (this.rand() - 0.5) * st.mid * 0.0008 + (last - st.mid) * 0.05),
      );
      const tick = Math.max(1, Math.round(st.mid * 0.0001));

      if (this.tick % 6 === 1) {
        for (const mm of ['sim-mm-1', 'sim-mm-2']) {
          cmds.push({ type: 'cancel_all', accountId: mm, symbol: inst.symbol });
          const offset = mm === 'sim-mm-1' ? 1 : 2;
          for (let lvl = 0; lvl < 8; lvl++) {
            const qty = Math.round(
              (0.05 + this.rand() * 0.5) * 10 ** inst.qtyDecimals * (inst.base === 'BTC' ? 1 : 10),
            );
            const q = Math.max(inst.minQty, qty);
            cmds.push(this.order(mm, inst, 'buy', st.mid - (offset + lvl * 2) * tick, q, 'GTC'));
            cmds.push(this.order(mm, inst, 'sell', st.mid + (offset + lvl * 2) * tick, q, 'GTC'));
          }
        }
      }
      if (this.rand() < 0.55) {
        const taker = this.rand() < 0.5 ? 'sim-taker-1' : 'sim-taker-2';
        const side = this.rand() < 0.5 ? 'buy' : 'sell';
        const qty = Math.max(
          inst.minQty,
          Math.round(this.rand() * 0.3 * 10 ** inst.qtyDecimals * (inst.base === 'BTC' ? 1 : 10)),
        );
        if (this.rand() < 0.5) {
          cmds.push({
            type: 'place',
            accountId: taker,
            clientOrderId: `sim-${this.tick}-${inst.symbol}`,
            symbol: inst.symbol,
            side,
            kind: 'market',
            qty,
            tif: 'IOC',
            postOnly: false,
            stp: 'cancel_newest',
          });
        } else {
          const px = side === 'buy' ? st.mid + 3 * tick : st.mid - 3 * tick;
          cmds.push(this.order(taker, inst, side, px, qty, 'IOC'));
        }
      }
    }
    await Promise.all(cmds.map((c) => this.sequencer.submit(c)));
  }

  private seq = 0;
  private order(
    accountId: string,
    inst: InstrumentConfig,
    side: 'buy' | 'sell',
    price: number,
    qty: number,
    tif: 'GTC' | 'IOC',
  ): Command {
    return {
      type: 'place',
      accountId,
      clientOrderId: `sim-${this.tick}-${++this.seq}`,
      symbol: inst.symbol,
      side,
      kind: 'limit',
      price: Math.min(inst.maxPrice, Math.max(1, price)),
      qty,
      tif,
      postOnly: false,
      stp: 'cancel_oldest',
    };
  }

  private fairValue(inst: InstrumentConfig): BotState {
    let st = this.state.get(inst.symbol);
    if (!st) {
      const book = this.exchange.book(inst.symbol);
      st = { mid: book?.lastPrice ?? inst.referencePrice ?? 10_000 };
      this.state.set(inst.symbol, st);
    }
    return st;
  }
}
