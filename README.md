# crossbook

crossbook is the core of an exchange: a limit order book with price-time-priority matching, written as a **deterministic state machine** behind an LMAX-style single-writer sequencer. Every command is group-committed to a PostgreSQL write-ahead journal _before_ it touches memory, so the entire venue (books, balances, fees) can be rebuilt bit-for-bit from the journal, and periodic hash-verified snapshots make that recovery fast. Settlement is holds-based, so an account can never trade funds it does not have. Fee maths is integer-only and provably conservative. The public feed is sequenced L2 market data over WebSocket, with gap detection. A React dashboard and a built-in market simulator make it something you can watch and trade against in one command.

## Features

- **Matching engine**: price-time priority, maker-price execution, limit and market orders, `GTC` / `IOC` / `FOK`, post-only, and amend (a size-down keeps queue priority; a reprice or size-up re-queues and may trade).
- **Market-order protection**: market orders run as IOC limits collared N bps through the touch, so a thin book can't fill you at an absurd price.
- **Self-trade prevention**: `cancel_newest`, `cancel_oldest` and `cancel_both`. FOK fillability ignores your own liquidity.
- **Pre-trade risk**: price bands around the last trade, max order notional, size limits, instrument halt/resume (cancels still allowed while halted), and duplicate `clientOrderId` rejection.
- **Holds-based ledger**: buys reserve `notional + worst-case fee`, sells reserve base. Price improvement is released immediately. Maker/taker fees go to a fee account, and every asset is conserved exactly.
- **Write-ahead journal + recovery**: group commit (one multi-row `INSERT` per batch), a single-writer Postgres advisory lock, a halt-on-uncertain-write policy, and SHA-256-verified snapshots with snapshot + tail replay.
- **Offline audit**: `npm run replay:verify` rebuilds state from genesis _and_ from the latest snapshot, then proves they agree and that every invariant holds.
- **Market data**: L2 snapshot followed by per-symbol contiguous `mdSeq` deltas, a trade tape, and private per-account order/balance streams. Slow consumers are shed rather than buffered without limit.
- **REST API**: Fastify 5 with zod validation, HMAC bearer tokens for accounts, and an admin token for deposits, withdrawals, halts, snapshots and live state verification.
- **Dashboard**: React 19 + Vite price ladder with cumulative depth, trade tape, order ticket, balances and open orders, rebuilt live from the sequenced feed.
- **Simulator**: market makers quoting a random-walk fair value plus takers, all through the public sequencer path. It doubles as a soak test.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    UI[React dashboard]
    API[REST clients]
    SIM[Simulator bots]
  end
  UI -- HTTP / WS --> F
  API -- HTTP --> F
  F[Fastify API<br/>zod validation, auth] -- Command --> Q[[Sequencer queue]]
  SIM -- Command --> Q
  Q -- "batch: stamp seq + ts" --> J[(PostgreSQL<br/>commands journal)]
  J -- "durable ack" --> E[Exchange state machine<br/>books, ledger, risk]
  E -- events --> H[Market-data hub]
  H -- "l2_snapshot / l2_update (mdSeq)<br/>trades, account events" --> UI
  E -. "every N commands" .-> S[(snapshots<br/>state + sha256)]
  S -. "restore + replay tail" .-> R[Recovery on boot]
  J -. replay .-> R
  R --> E
```

**The hot path in one sentence:** requests become `Command`s, the sequencer drains its queue into a batch, stamps each command with a sequence number and a monotonic timestamp, appends the batch to the journal in one write, and only then applies each command to the in-memory `Exchange`, whose emitted events feed the HTTP responses and the WebSocket hub.

| Module                       | Responsibility                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `src/engine/order-book.ts`   | Price levels (sorted array + map), FIFO queues as doubly linked lists for O(1) cancel              |
| `src/exchange/exchange.ts`   | The deterministic state machine: place / cancel / amend / STP / settlement / snapshot / invariants |
| `src/ledger/ledger.ts`       | Available/held balances; the only way funds move                                                   |
| `src/risk/risk.ts`           | Shape checks, price bands, notional caps, market collars, fee and hold maths                       |
| `src/sequencer/sequencer.ts` | Single writer, group commit, journal-before-apply, halt on uncertain writes, snapshots             |
| `src/journal/*`              | `Journal` interface, Postgres and in-memory implementations, recovery, offline verifier            |
| `src/marketdata/hub.ts`      | Event fan-out: sequenced L2 deltas, trade tape, private account streams                            |
| `src/server/app.ts`          | REST + WebSocket API                                                                               |
| `web/`                       | Dashboard                                                                                          |

### Units

Everything is an integer. A price is in ticks of `10^-priceDecimals` quote per base, and a quantity is in lots of `10^-qtyDecimals` base, so a quote balance is in units of `10^-(priceDecimals + qtyDecimals)`. For `BTC-USD` that means `9_500_000` is $95,000.00, `10_000` is 1 BTC, and USD balances are in micro-dollars. Boot fails if two instruments disagree on an asset's scale, or if `maxPrice × maxQty` (plus fees) could overflow a safe integer. Deposits are capped so exchange-wide totals stay exact.

Lockfiles are not committed; `package.json` pins caret ranges of current stable releases (CI installs fresh on every run).

## Tech stack

TypeScript 6 on Node 22 · Fastify 5 + `@fastify/websocket` · zod 4 · PostgreSQL 16 (`pg`) · React 19 + Vite 8 · Vitest 5 + fast-check (property tests) · ESLint 10 + typescript-eslint + Prettier · Docker Compose · GitHub Actions

## Quick start

**One command (Docker):**

```bash
docker compose up --build
# dashboard + API on http://localhost:8080 — click "Open a demo account" and trade against the simulator
```

**Local Node, no database (in-memory journal):**

```bash
npm install && npm run web:install
npm run build && npm run web:build
JOURNAL=memory SIMULATOR=true npm start          # http://localhost:8080
```

**Local Node with Postgres (durable):**

```bash
cp .env.example .env                              # then edit secrets
export $(grep -v '^#' .env | xargs)
npm start
# kill it at any point, start it again: state is recovered from snapshot + journal
DATABASE_URL=$DATABASE_URL npm run replay:verify  # prove full replay == snapshot recovery
```

For dashboard development, run `npm run dev` (API on :8080) and `npm run web:dev` (Vite on :5173, which proxies `/v1`).

### Try the API

```bash
# a funded demo account ($1M, 100 BTC, 100 ETH) and its bearer token
TOKEN=$(curl -s -XPOST localhost:8080/v1/dev/accounts -H 'content-type: application/json' -d '{}' | jq -r .token)

# rest a bid: 0.5 BTC at $94,000.00
curl -s -XPOST localhost:8080/v1/orders -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"symbol":"BTC-USD","side":"buy","price":9400000,"qty":5000,"postOnly":true}'

# market sell 0.1 BTC (IOC, collared 2% through the touch)
curl -s -XPOST localhost:8080/v1/orders -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"symbol":"BTC-USD","side":"sell","kind":"market","qty":1000}'

curl -s localhost:8080/v1/book/BTC-USD?depth=5
curl -s localhost:8080/v1/balances -H "authorization: Bearer $TOKEN"
curl -s localhost:8080/v1/admin/verify -H "authorization: Bearer $ADMIN_TOKEN"   # {seq, stateHash, invariants: "ok"}
```

| Method                     | Path                                             | Notes                                                                |
| -------------------------- | ------------------------------------------------ | -------------------------------------------------------------------- |
| `GET`                      | `/health`                                        | sequencer stats, queue depth, subscribers                            |
| `GET`                      | `/v1/instruments`                                | configs, halted flag, touch, asset scales                            |
| `GET`                      | `/v1/book/:symbol?depth=`                        | aggregated L2                                                        |
| `GET`                      | `/v1/trades/:symbol`                             | recent trades                                                        |
| `POST`                     | `/v1/orders`                                     | place; responds with final status and fills                          |
| `GET` / `DELETE`           | `/v1/orders`                                     | list open / cancel all (`?symbol=`)                                  |
| `GET` / `PATCH` / `DELETE` | `/v1/orders/:id`                                 | read / amend `{qty?, price?}` / cancel                               |
| `GET`                      | `/v1/balances`                                   | available and held per asset                                         |
| `POST`                     | `/v1/admin/deposits`, `/v1/admin/withdraws`      | admin token                                                          |
| `POST`                     | `/v1/admin/instruments/:symbol/halt` \| `resume` | admin token                                                          |
| `GET` / `POST`             | `/v1/admin/verify` / `/v1/admin/snapshot`        | live invariant check + state hash / force snapshot                   |
| `POST`                     | `/v1/dev/accounts`                               | only when `ALLOW_DEV_ENDPOINTS=true`                                 |
| `WS`                       | `/v1/stream?symbols=BTC-USD,ETH-USD&token=`      | `l2_snapshot`, `l2_update`, `trades`, `instrument_status`, `account` |

Engine rejections map to `404` (unknown instrument/order, including _other people's_ orders, so existence isn't leaked) or `422` with the reason (`price_band`, `insufficient_funds`, `post_only_would_cross`, `fok_not_fillable`, …). Malformed input is a `400` with field-level issues.

## Testing

```bash
npm test                                   # everything; Postgres tests auto-skip without DATABASE_URL
DATABASE_URL=postgres://postgres:postgres@localhost:5432/crossbook_test npm test
FC_RUNS=2000 npm run test:unit             # crank up the property tests
npm run bench                              # engine throughput + latency percentiles
```

- **Unit** (`test/unit`): book structure, price-time priority, partial fills, IOC/FOK/post-only/market collars, every STP mode, amend priority rules, fees, price improvement, bands, halts, funding.
- **Property** (`test/property`): fast-check generates thousands of random command streams (deposits, withdrawals, every order type, cancels, amends, halts across two instruments with fees). After **every** command it asserts that no book is crossed, level totals match, each order's hold covers its needs, held balances equal the sum of order holds, and every asset is conserved. It also asserts that replay is deterministic (identical events and state hash) and that snapshot → JSON → restore → replay-the-tail is indistinguishable from a full replay. A guard test fails if the generator stops producing trades.
- **Integration** (`test/integration`): the sequencer (group commit, maxBatch, journal failure halts without applying, monotonic clock, snapshots, tamper detection, a regression test for a pump race); the HTTP API end to end via `inject`; a real WebSocket client that rebuilds the book from snapshot + deltas while the simulator trades and must match the server book exactly; and Postgres (round-trip, duplicate-seq conflict, single-writer advisory lock, and a "crash" followed by recovery that must reproduce the exact state hash by both snapshot and full replay).

Benchmark on a laptop-class container, 200k mixed commands, invariants checked at the end: **~119k commands/s single-threaded, p50 3.8 µs, p99 32 µs** per command (engine only, no I/O).

## Design decisions and trade-offs

- **Determinism over convenience.** The engine reads no clock, RNG or I/O. Timestamps are stamped by the sequencer and journaled, and order IDs are sequence numbers. This is what makes replay, snapshot verification and the property tests possible, and it's why `Map` iteration order is never relied on for anything that is snapshotted.
- **Journal the input, not the output.** Commands (including ones that end up rejected) are the source of truth, and events are derived. Rejected commands are cheap to replay and keep sequence numbers gap-free.
- **Journal before apply, halt on doubt.** If a journal write fails we can't know whether it committed, so the sequencer rejects everything and the process exits for the supervisor to restart and recover. Availability is traded for never serving state the journal doesn't contain.
- **One writer.** A single sequencer per database, enforced by `pg_try_advisory_lock`, gives total order without distributed consensus. Scaling out means sharding instruments across sequencers (see roadmap), not multi-writer.
- **Group commit.** While a batch is fsyncing, new commands queue up and go out together, so throughput rises with load while each command still waits for exactly one fsync.
- **Holds with ceiling fees.** Buy orders reserve `notional + ceil(notional × maxFeeBps)` and actual fees are `floor`. Because every fill executes at or better than the limit and at a fee rate no higher than the max, the cost of any fill is at most what was reserved for that quantity, so the hold covers every possible sequence of partial fills. `checkInvariants` asserts this after each command in the property tests.
- **Integers, not decimals.** Prices, quantities and balances are safe integers with per-asset scales. A bigint ledger would remove the size caps at some cost in speed and ergonomics.
- **Sorted-array price levels.** Inserting a _new_ level is O(n), which is fine for the hundreds of active levels near the touch and cache-friendly; a B-tree or skip list is on the roadmap for very deep books.
- **Stateless HMAC tokens.** These keep auth out of the deterministic core. A real venue would put API-key management and OIDC in front.

## Roadmap

- Stop and stop-limit orders, triggered deterministically by last-trade price
- Instrument lifecycle as journaled commands (list / delist / change fees) instead of static config
- Persisted trade and order-history projections with cursor pagination
- Idempotency keys on `POST /v1/orders` so retries after timeouts are safe
- Instrument sharding across multiple sequencers, with a hot standby replaying the journal for failover
- Prometheus metrics (batch size, fsync latency, queue depth, match latency) and OpenTelemetry traces

## License

MIT © Milind Patel
