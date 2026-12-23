import type { SequencedCommand } from '../engine/types.js';
import type { ExchangeSnapshot } from '../exchange/exchange.js';

export interface StoredSnapshot {
  seq: number;
  hash: string;
  state: ExchangeSnapshot;
}

/**
 * Write-ahead command journal. The journal is the source of truth: exchange state is a pure
 * function of the commands in it, and snapshots are only an optimisation for recovery time.
 */
export interface Journal {
  /** Create schema and take the single-writer lock. Must be called before append. */
  open(): Promise<void>;
  /** Durably append a contiguous batch atomically (all or nothing). */
  append(batch: SequencedCommand[]): Promise<void>;
  /** Commands with seq >= fromSeq in order, at most `limit`. */
  read(fromSeq: number, limit: number): Promise<SequencedCommand[]>;
  lastSeq(): Promise<number>;
  saveSnapshot(s: StoredSnapshot): Promise<void>;
  latestSnapshot(): Promise<StoredSnapshot | null>;
  close(): Promise<void>;
}

export class JournalConflictError extends Error {}

/** In-memory journal for tests and the no-database demo mode. */
export class MemoryJournal implements Journal {
  readonly commands: SequencedCommand[] = [];
  readonly snapshots: StoredSnapshot[] = [];
  /** Test hook: make the next append fail. */
  failNextAppend: Error | null = null;

  async open(): Promise<void> {}

  async append(batch: SequencedCommand[]): Promise<void> {
    if (this.failNextAppend) {
      const e = this.failNextAppend;
      this.failNextAppend = null;
      throw e;
    }
    let expected = (this.commands.at(-1)?.seq ?? 0) + 1;
    for (const c of batch) {
      if (c.seq !== expected++) throw new JournalConflictError(`non-contiguous seq ${c.seq}`);
    }
    // structuredClone mimics serialisation: later mutation of the caller's objects can't leak in
    this.commands.push(...structuredClone(batch));
  }

  async read(fromSeq: number, limit: number): Promise<SequencedCommand[]> {
    const start = this.commands.findIndex((c) => c.seq >= fromSeq);
    if (start < 0) return [];
    return structuredClone(this.commands.slice(start, start + limit));
  }

  async lastSeq(): Promise<number> {
    return this.commands.at(-1)?.seq ?? 0;
  }

  async saveSnapshot(s: StoredSnapshot): Promise<void> {
    this.snapshots.push(structuredClone(s));
  }

  async latestSnapshot(): Promise<StoredSnapshot | null> {
    const s = this.snapshots.at(-1);
    return s ? structuredClone(s) : null;
  }

  async close(): Promise<void> {}
}
