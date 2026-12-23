import type { Command, ExchangeEvent, SequencedCommand } from '../engine/types.js';
import { hashSnapshot, type Exchange } from '../exchange/exchange.js';
import type { Journal } from '../journal/journal.js';

export interface CommandResult {
  seq: number;
  ts: number;
  events: ExchangeEvent[];
}

export interface SequencerOptions {
  maxBatch?: number;
  snapshotEvery?: number;
  clock?: () => number;
  onEvents?: (events: ExchangeEvent[], sc: SequencedCommand) => void;
  onError?: (err: unknown) => void;
}

interface Pending {
  command: Command;
  resolve: (r: CommandResult) => void;
  reject: (e: unknown) => void;
}

export class SequencerHaltedError extends Error {
  constructor(override readonly cause: unknown) {
    super(`sequencer halted after journal failure: ${String((cause as Error)?.message ?? cause)}`);
  }
}

/**
 * Single-writer sequencer (LMAX-style). Commands queue up while the previous batch is being
 * fsynced, then the whole queue is stamped, journaled in ONE write (group commit) and only
 * then applied to the in-memory exchange. A command is never applied before it is durable,
 * so a crash can lose at most un-acknowledged requests, never acknowledged state.
 *
 * If a journal write fails we cannot know whether it committed, so the sequencer halts:
 * every later submit is rejected and the process should restart and recover from the
 * journal, which is the only safe source of truth.
 */
export class Sequencer {
  private queue: Pending[] = [];
  /** Set and cleared synchronously so a submit can never observe a finished-but-set pump. */
  private running = false;
  private pumping: Promise<void> = Promise.resolve();
  private halted: SequencerHaltedError | null = null;
  private lastTs = 0;
  private lastSnapshotSeq: number;
  private readonly maxBatch: number;
  private readonly snapshotEvery: number;
  private readonly clock: () => number;
  /** Stats for /metrics-ish introspection. */
  readonly stats = { batches: 0, commands: 0, maxBatchSeen: 0, snapshots: 0 };

  constructor(
    private readonly exchange: Exchange,
    private readonly journal: Journal,
    private readonly opts: SequencerOptions = {},
  ) {
    this.maxBatch = opts.maxBatch ?? 256;
    this.snapshotEvery = opts.snapshotEvery ?? 1000;
    this.clock = opts.clock ?? Date.now;
    this.lastSnapshotSeq = exchange.sequence;
  }

  get isHalted(): boolean {
    return this.halted !== null;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  submit(command: Command): Promise<CommandResult> {
    if (this.halted) return Promise.reject(this.halted);
    return new Promise((resolve, reject) => {
      this.queue.push({ command, resolve, reject });
      if (!this.running) {
        this.running = true;
        this.pumping = this.pump();
      }
    });
  }

  /** Wait until everything submitted so far has been journaled and applied. */
  async drain(): Promise<void> {
    while (this.running) await this.pumping;
  }

  private async pump(): Promise<void> {
    try {
      await this.pumpLoop();
    } catch (err) {
      this.running = false;
      this.opts.onError?.(err);
    }
  }

  private async pumpLoop(): Promise<void> {
    // yield once so commands submitted in the same tick share the first batch
    await Promise.resolve();
    for (;;) {
      // The emptiness check and clearing `running` happen in the same synchronous step:
      // a submit can never land in between and be stranded in the queue.
      if (this.queue.length === 0 || this.halted) {
        this.running = false;
        return;
      }
      const batch = this.queue.splice(0, this.maxBatch);
      const base = this.exchange.sequence;
      const stamped: SequencedCommand[] = batch.map((p, i) => {
        // monotonic timestamps even if the wall clock steps backwards
        this.lastTs = Math.max(this.lastTs, this.clock());
        return { seq: base + i + 1, ts: this.lastTs, command: p.command };
      });
      try {
        await this.journal.append(stamped);
      } catch (err) {
        this.halted = new SequencerHaltedError(err);
        for (const p of batch) p.reject(this.halted);
        for (const p of this.queue.splice(0)) p.reject(this.halted);
        this.running = false;
        this.opts.onError?.(err);
        return;
      }
      this.stats.batches++;
      this.stats.commands += stamped.length;
      this.stats.maxBatchSeen = Math.max(this.stats.maxBatchSeen, stamped.length);
      for (let i = 0; i < stamped.length; i++) {
        const sc = stamped[i]!;
        const p = batch[i]!;
        let events: ExchangeEvent[];
        try {
          events = this.exchange.apply(sc);
        } catch (err) {
          // An engine bug. State is now suspect: halt rather than serve wrong data.
          this.halted = new SequencerHaltedError(err);
          p.reject(this.halted);
          for (const rest of batch.slice(i + 1)) rest.reject(this.halted);
          for (const q of this.queue.splice(0)) q.reject(this.halted);
          this.running = false;
          this.opts.onError?.(err);
          return;
        }
        p.resolve({ seq: sc.seq, ts: sc.ts, events });
        try {
          this.opts.onEvents?.(events, sc);
        } catch (err) {
          this.opts.onError?.(err);
        }
      }
      await this.maybeSnapshot();
    }
  }

  private async maybeSnapshot(): Promise<void> {
    if (this.exchange.sequence - this.lastSnapshotSeq < this.snapshotEvery) return;
    await this.snapshotNow();
  }

  async snapshotNow(): Promise<void> {
    const state = this.exchange.snapshot();
    try {
      await this.journal.saveSnapshot({ seq: state.lastSeq, hash: hashSnapshot(state), state });
      this.lastSnapshotSeq = state.lastSeq;
      this.stats.snapshots++;
    } catch (err) {
      // Snapshots are an optimisation; failing one is not fatal.
      this.opts.onError?.(err);
    }
  }
}
