import { fileURLToPath } from 'node:url';
import { DEFAULT_INSTRUMENTS, assetScales } from '../config/instruments.js';
import { loadEnv } from '../config/env.js';
import { TokenService } from '../auth/tokens.js';
import { MemoryJournal, type Journal } from '../journal/journal.js';
import { PgJournal } from '../journal/pg-journal.js';
import { recover } from '../journal/recovery.js';
import { MarketDataHub } from '../marketdata/hub.js';
import { Sequencer } from '../sequencer/sequencer.js';
import { Simulator } from '../sim/simulator.js';
import { buildApp } from './app.js';

const env = loadEnv();
assetScales(DEFAULT_INSTRUMENTS); // fail fast on inconsistent asset scales

const journal: Journal = env.JOURNAL === 'postgres' ? new PgJournal(env.DATABASE_URL!) : new MemoryJournal();
await journal.open();

const { exchange, report } = await recover(journal, DEFAULT_INSTRUMENTS);
exchange.checkInvariants();

const hub = new MarketDataHub(exchange);
/** Filled in once the app exists; the sequencer's error hook only needs it lazily. */
const ref: { app?: Awaited<ReturnType<typeof buildApp>> } = {};
const sequencer = new Sequencer(exchange, journal, {
  maxBatch: env.MAX_BATCH,
  snapshotEvery: env.SNAPSHOT_EVERY,
  onEvents: (events) => hub.publish(events),
  onError: (err) => {
    ref.app?.log.error({ err }, 'sequencer error');
    if (sequencer.isHalted) {
      // Journal state is uncertain: exit and let the supervisor restart + recover.
      ref.app?.log.fatal('sequencer halted; exiting for recovery');
      setTimeout(() => process.exit(1), 100);
    }
  },
});

const app = await buildApp({
  exchange,
  sequencer,
  hub,
  tokens: new TokenService(env.TOKEN_SECRET),
  adminToken: env.ADMIN_TOKEN,
  allowDevEndpoints: env.ALLOW_DEV_ENDPOINTS,
  webDist: fileURLToPath(new URL('../../web/dist', import.meta.url)),
  logger: { level: env.LOG_LEVEL },
});
ref.app = app;
app.log.info({ recovery: report, journal: env.JOURNAL }, 'state recovered');

let sim: Simulator | undefined;
if (env.SIMULATOR) {
  sim = new Simulator(exchange, sequencer, {
    intervalMs: env.SIMULATOR_INTERVAL_MS,
    onError: (e) => app.log.warn({ err: e }, 'simulator step failed'),
  });
  await sim.start();
  app.log.info('simulator running');
}

await app.listen({ port: env.PORT, host: env.HOST });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down');
  sim?.stop();
  await app.close();
  await sequencer.drain();
  await sequencer.snapshotNow();
  await journal.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
