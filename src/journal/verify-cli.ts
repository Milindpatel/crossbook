/**
 * Offline audit: rebuild state twice (from genesis, and from the latest snapshot) and prove
 * both paths agree and every invariant holds. Exit code 1 on any divergence.
 *
 *   DATABASE_URL=postgres://... npm run replay:verify
 */
import { DEFAULT_INSTRUMENTS } from '../config/instruments.js';
import { PgJournal } from './pg-journal.js';
import { recover } from './recovery.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(2);
}
const journal = new PgJournal(url, { lock: false });
await journal.open();
try {
  const genesis = await recover(journal, DEFAULT_INSTRUMENTS, { useSnapshot: false });
  const fast = await recover(journal, DEFAULT_INSTRUMENTS);
  genesis.exchange.checkInvariants();
  console.log('full replay   ', genesis.report);
  console.log('snapshot+tail ', fast.report);
  if (genesis.report.hash !== fast.report.hash) {
    console.error('DIVERGENCE: snapshot recovery does not match full replay');
    process.exitCode = 1;
  } else {
    console.log(`OK: ${genesis.report.lastSeq} commands, state hash ${genesis.report.hash}`);
  }
} finally {
  await journal.close();
}
