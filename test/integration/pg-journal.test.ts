import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_INSTRUMENTS } from '../../src/config/instruments.js';
import { Exchange } from '../../src/exchange/exchange.js';
import { JournalConflictError } from '../../src/journal/journal.js';
import { PgJournal, WriterLockError } from '../../src/journal/pg-journal.js';
import { recover } from '../../src/journal/recovery.js';
import { Sequencer } from '../../src/sequencer/sequencer.js';
import { Simulator } from '../../src/sim/simulator.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('PostgreSQL journal (requires DATABASE_URL)', () => {
  let admin: PgJournal;

  beforeAll(async () => {
    admin = new PgJournal(url!, { lock: false });
    await admin.open();
  });
  afterAll(async () => {
    await admin.close();
  });
  beforeEach(async () => {
    await admin.truncate();
  });

  it('round-trips commands and rejects a duplicate sequence', async () => {
    const j = new PgJournal(url!);
    await j.open();
    try {
      await j.append([
        { seq: 1, ts: 10, command: { type: 'deposit', accountId: 'a', asset: 'USD', amount: 5 } },
        { seq: 2, ts: 11, command: { type: 'halt', symbol: 'BTC-USD' } },
      ]);
      expect(await j.lastSeq()).toBe(2);
      expect(await j.read(2, 10)).toEqual([{ seq: 2, ts: 11, command: { type: 'halt', symbol: 'BTC-USD' } }]);
      await expect(
        j.append([{ seq: 2, ts: 12, command: { type: 'resume', symbol: 'BTC-USD' } }]),
      ).rejects.toBeInstanceOf(JournalConflictError);
    } finally {
      await j.close();
    }
  });

  it('allows only one writer per database (advisory lock)', async () => {
    const first = new PgJournal(url!);
    await first.open();
    const second = new PgJournal(url!);
    await expect(second.open()).rejects.toBeInstanceOf(WriterLockError);
    await second.close();
    await first.close();
    // lock is released on close, so a new writer can take over
    const third = new PgJournal(url!);
    await third.open();
    await third.close();
  });

  it('recovers identical state after a restart, via snapshot+tail and via full replay', async () => {
    const j1 = new PgJournal(url!);
    await j1.open();
    const ex1 = new Exchange(DEFAULT_INSTRUMENTS);
    const seq1 = new Sequencer(ex1, j1, { snapshotEvery: 150, maxBatch: 64 });
    const sim = new Simulator(ex1, seq1, { intervalMs: 1_000_000, seed: 99 });
    await sim.start();
    sim.stop();
    for (let i = 0; i < 40; i++) await sim.step();
    await seq1.drain();
    const hash = ex1.stateHash();
    const lastSeq = ex1.sequence;
    expect(lastSeq).toBeGreaterThan(300);
    await j1.close(); // "crash" (no final snapshot)

    const j2 = new PgJournal(url!);
    await j2.open();
    try {
      const fast = await recover(j2, DEFAULT_INSTRUMENTS);
      expect(fast.report.fromSnapshot).not.toBeNull();
      expect(fast.report.replayed).toBeLessThan(lastSeq);
      expect(fast.report.lastSeq).toBe(lastSeq);
      expect(fast.exchange.stateHash()).toBe(hash);
      fast.exchange.checkInvariants();

      const full = await recover(j2, DEFAULT_INSTRUMENTS, { useSnapshot: false });
      expect(full.report.replayed).toBe(lastSeq);
      expect(full.exchange.stateHash()).toBe(hash);

      // and the recovered exchange keeps sequencing where the old one stopped
      const seq2 = new Sequencer(fast.exchange, j2);
      const r = await seq2.submit({ type: 'deposit', accountId: 'after', asset: 'USD', amount: 1 });
      expect(r.seq).toBe(lastSeq + 1);
    } finally {
      await j2.close();
    }
  });
});
