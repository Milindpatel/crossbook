import pg from 'pg';
import type { SequencedCommand } from '../engine/types.js';
import type { Journal, StoredSnapshot } from './journal.js';
import { JournalConflictError } from './journal.js';

const SCHEMA = `
create table if not exists commands (
  seq   bigint primary key,
  ts    bigint not null,
  body  jsonb  not null
);
create table if not exists snapshots (
  seq        bigint primary key,
  hash       text   not null,
  state      jsonb  not null,
  created_at timestamptz not null default now()
);
`;

/** Arbitrary constant identifying "the crossbook writer" for pg_try_advisory_lock. */
const WRITER_LOCK_KEY = 0x63726f7373; // "cross"

export class WriterLockError extends Error {}

/**
 * PostgreSQL journal. Each batch is a single multi-row INSERT (one fsync for the whole group
 * commit). A session-level advisory lock, held on a dedicated connection for the life of the
 * process, guarantees there is only ever one sequencer writing to a given database.
 */
export class PgJournal implements Journal {
  private readonly pool: pg.Pool;
  private lockClient: pg.PoolClient | null = null;

  constructor(
    connectionString: string,
    private readonly opts: { lock?: boolean } = {},
  ) {
    this.pool = new pg.Pool({ connectionString, max: 4 });
  }

  async open(): Promise<void> {
    await this.pool.query(SCHEMA);
    if (this.opts.lock === false) return;
    const client = await this.pool.connect();
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [
      WRITER_LOCK_KEY,
    ]);
    if (!rows[0]?.ok) {
      client.release();
      throw new WriterLockError('another crossbook sequencer holds the writer lock for this database');
    }
    this.lockClient = client;
  }

  async append(batch: SequencedCommand[]): Promise<void> {
    if (batch.length === 0) return;
    try {
      await this.pool.query(
        `insert into commands (seq, ts, body)
         select * from unnest($1::bigint[], $2::bigint[], $3::jsonb[])`,
        [batch.map((c) => c.seq), batch.map((c) => c.ts), batch.map((c) => JSON.stringify(c.command))],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new JournalConflictError('sequence already journaled: is another writer running?');
      }
      throw err;
    }
  }

  async read(fromSeq: number, limit: number): Promise<SequencedCommand[]> {
    const { rows } = await this.pool.query<{ seq: string; ts: string; body: SequencedCommand['command'] }>(
      'select seq, ts, body from commands where seq >= $1 order by seq limit $2',
      [fromSeq, limit],
    );
    return rows.map((r) => ({ seq: Number(r.seq), ts: Number(r.ts), command: r.body }));
  }

  async lastSeq(): Promise<number> {
    const { rows } = await this.pool.query<{ seq: string | null }>('select max(seq) as seq from commands');
    return Number(rows[0]?.seq ?? 0);
  }

  async saveSnapshot(s: StoredSnapshot): Promise<void> {
    await this.pool.query(
      'insert into snapshots (seq, hash, state) values ($1, $2, $3) on conflict (seq) do nothing',
      [s.seq, s.hash, JSON.stringify(s.state)],
    );
    // keep the 5 most recent snapshots
    await this.pool.query(
      'delete from snapshots where seq not in (select seq from snapshots order by seq desc limit 5)',
    );
  }

  async latestSnapshot(): Promise<StoredSnapshot | null> {
    const { rows } = await this.pool.query<{ seq: string; hash: string; state: StoredSnapshot['state'] }>(
      'select seq, hash, state from snapshots order by seq desc limit 1',
    );
    const r = rows[0];
    return r ? { seq: Number(r.seq), hash: r.hash, state: r.state } : null;
  }

  /** Test helper: wipe all data. */
  async truncate(): Promise<void> {
    await this.pool.query('truncate commands, snapshots');
  }

  async close(): Promise<void> {
    if (this.lockClient) {
      await this.lockClient.query('select pg_advisory_unlock($1)', [WRITER_LOCK_KEY]).catch(() => {});
      this.lockClient.release();
      this.lockClient = null;
    }
    await this.pool.end();
  }
}
