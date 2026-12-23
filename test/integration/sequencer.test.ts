import { describe, expect, it } from 'vitest';
import { Exchange } from '../../src/exchange/exchange.js';
import { MemoryJournal } from '../../src/journal/journal.js';
import { recover } from '../../src/journal/recovery.js';
import { Sequencer, SequencerHaltedError } from '../../src/sequencer/sequencer.js';
import { BTC } from '../helpers.js';

describe('Sequencer', () => {
  it('group-commits concurrent submits into one journal write and assigns contiguous seqs', async () => {
    const journal = new MemoryJournal();
    let appends = 0;
    const orig = journal.append.bind(journal);
    journal.append = async (b) => {
      appends++;
      return orig(b);
    };
    const seq = new Sequencer(new Exchange([BTC]), journal, { maxBatch: 100 });
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        seq.submit({ type: 'deposit', accountId: `a${i}`, asset: 'USD', amount: 1 }),
      ),
    );
    expect(results.map((r) => r.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(appends).toBe(1);
    expect(seq.stats.maxBatchSeen).toBe(50);
  });

  it('never strands a command submitted while the pump is winding down (regression)', async () => {
    const seq = new Sequencer(new Exchange([BTC]), new MemoryJournal(), { snapshotEvery: 3 });
    const run = async (i: number) =>
      seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: i + 1 });
    // each submit is issued from the continuation of the previous one, at varying microtask depths
    for (let i = 0; i < 200; i++) {
      const r = await (i % 2 ? run(i) : run(i).then((x) => x));
      expect(r.seq).toBe(i + 1);
    }
    await seq.drain();
    expect(seq.queueDepth).toBe(0);
  });

  it('respects maxBatch', async () => {
    const seq = new Sequencer(new Exchange([BTC]), new MemoryJournal(), { maxBatch: 8 });
    await Promise.all(
      Array.from({ length: 20 }, () =>
        seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: 1 }),
      ),
    );
    expect(seq.stats.batches).toBe(3);
  });

  it('never applies a command whose journal write failed, and halts', async () => {
    const ex = new Exchange([BTC]);
    const journal = new MemoryJournal();
    const seq = new Sequencer(ex, journal);
    await seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: 10 });
    journal.failNextAppend = new Error('disk on fire');
    await expect(
      seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: 99 }),
    ).rejects.toBeInstanceOf(SequencerHaltedError);
    expect(ex.balances('a').USD!.available).toBe(10);
    expect(ex.sequence).toBe(1);
    expect(seq.isHalted).toBe(true);
    await expect(
      seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: 1 }),
    ).rejects.toBeInstanceOf(SequencerHaltedError);
  });

  it('stamps monotonic timestamps even when the clock goes backwards', async () => {
    const times = [1000, 900, 1100];
    const seq = new Sequencer(new Exchange([BTC]), new MemoryJournal(), {
      clock: () => times.shift() ?? 0,
      maxBatch: 1,
    });
    const r = [];
    for (let i = 0; i < 3; i++)
      r.push(await seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: 1 }));
    expect(r.map((x) => x.ts)).toEqual([1000, 1000, 1100]);
  });

  it('takes periodic snapshots that recovery uses to skip replay', async () => {
    const journal = new MemoryJournal();
    const ex = new Exchange([BTC]);
    const seq = new Sequencer(ex, journal, { snapshotEvery: 10, maxBatch: 4 });
    for (let i = 0; i < 25; i++)
      await seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: i + 1 });
    expect(journal.snapshots.map((s) => s.seq)).toEqual([10, 20]);
    const { exchange, report } = await recover(journal, [BTC]);
    expect(report).toMatchObject({ fromSnapshot: 20, replayed: 5, lastSeq: 25 });
    expect(exchange.stateHash()).toBe(ex.stateHash());
  });

  it('detects a tampered snapshot', async () => {
    const journal = new MemoryJournal();
    const seq = new Sequencer(new Exchange([BTC]), journal, { snapshotEvery: 1 });
    await seq.submit({ type: 'deposit', accountId: 'a', asset: 'USD', amount: 5 });
    journal.snapshots[0]!.state.ledger.balances[0]![2] = 5_000_000;
    await expect(recover(journal, [BTC])).rejects.toThrow(/corrupt/);
  });
});
