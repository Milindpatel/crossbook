import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { assetScales } from '../config/instruments.js';
import type { Command, ExchangeEvent, RejectReason } from '../engine/types.js';
import type { Exchange } from '../exchange/exchange.js';
import { ACCOUNT_ID_RE, safeEqual, type TokenService } from '../auth/tokens.js';
import type { MarketDataHub, StreamMessage } from '../marketdata/hub.js';
import { SequencerHaltedError, type Sequencer } from '../sequencer/sequencer.js';

export interface AppDeps {
  exchange: Exchange;
  sequencer: Sequencer;
  hub: MarketDataHub;
  tokens: TokenService;
  adminToken: string;
  allowDevEndpoints: boolean;
  webDist?: string;
  logger?: boolean | { level: string };
}

const int = z.number().int().safe();
const symbolParam = z.object({ symbol: z.string().min(1).max(32) });
const orderIdParam = z.object({ id: z.coerce.number().int().positive() });

const PlaceBody = z
  .object({
    symbol: z.string().min(1).max(32),
    side: z.enum(['buy', 'sell']),
    kind: z.enum(['limit', 'market']).default('limit'),
    price: int.positive().optional(),
    qty: int.positive(),
    tif: z.enum(['GTC', 'IOC', 'FOK']).optional(),
    postOnly: z.boolean().default(false),
    stp: z.enum(['cancel_newest', 'cancel_oldest', 'cancel_both']).default('cancel_newest'),
    clientOrderId: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,64}$/)
      .optional(),
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.kind === 'limit' && o.price === undefined)
      ctx.addIssue({ code: 'custom', message: 'price is required for limit orders', path: ['price'] });
    if (o.kind === 'market' && o.price !== undefined)
      ctx.addIssue({ code: 'custom', message: 'market orders take no price', path: ['price'] });
    if (o.kind === 'market' && o.tif === 'GTC')
      ctx.addIssue({ code: 'custom', message: 'market orders must be IOC or FOK', path: ['tif'] });
    if (o.postOnly && (o.kind === 'market' || (o.tif && o.tif !== 'GTC')))
      ctx.addIssue({ code: 'custom', message: 'postOnly requires a GTC limit order', path: ['postOnly'] });
  });

const AmendBody = z
  .object({ qty: int.positive().optional(), price: int.positive().optional() })
  .strict()
  .refine((b) => b.qty !== undefined || b.price !== undefined, { message: 'qty or price required' });

const FundsBody = z
  .object({
    accountId: z.string().regex(ACCOUNT_ID_RE),
    asset: z.string().min(1).max(16),
    amount: int.positive(),
  })
  .strict();

const DevAccountBody = z
  .object({
    name: z
      .string()
      .regex(/^[a-z0-9-]{1,20}$/)
      .optional(),
  })
  .strict()
  .optional();

const REJECT_STATUS: Partial<Record<RejectReason, number>> = {
  unknown_instrument: 404,
  unknown_order: 404,
  not_owner: 404, // don't leak existence of other accounts' orders
  insufficient_funds: 422,
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { exchange, sequencer, hub, tokens } = deps;
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 64 * 1024 });
  await app.register(fastifyWebsocket, { options: { maxPayload: 4096 } });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: 'validation_error',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof HttpError)
      return reply.status(err.status).send({ error: err.code, message: err.message });
    if (err instanceof SequencerHaltedError) {
      return reply
        .status(503)
        .send({ error: 'sequencer_halted', message: 'exchange is recovering, retry later' });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500)
      return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal_error' });
  });

  const account = (req: FastifyRequest): string => {
    const id = tokens.verify(bearer(req));
    if (!id) throw new HttpError(401, 'unauthorized', 'valid bearer token required');
    return id;
  };
  const admin = (req: FastifyRequest): void => {
    const t = bearer(req);
    if (!t || !safeEqual(t, deps.adminToken))
      throw new HttpError(401, 'unauthorized', 'admin token required');
  };

  async function run(command: Command) {
    return sequencer.submit(command);
  }

  function rejection(events: ExchangeEvent[]) {
    return events.find((e) => e.type === 'order_rejected' || e.type === 'command_rejected') as
      Extract<ExchangeEvent, { type: 'order_rejected' | 'command_rejected' }> | undefined;
  }

  function sendRejection(reply: FastifyReply, seq: number, reason: RejectReason) {
    return reply.status(REJECT_STATUS[reason] ?? 422).send({ error: reason, seq });
  }

  // ------------------------------------------------------------------ public

  app.get('/health', async () => ({
    status: sequencer.isHalted ? 'halted' : 'ok',
    seq: exchange.sequence,
    queueDepth: sequencer.queueDepth,
    subscribers: hub.subscriberCount,
    sequencer: sequencer.stats,
  }));

  app.get('/v1/instruments', async () => ({
    instruments: exchange.instrumentList(),
    assetScales: assetScales(exchange.instrumentList()),
  }));

  app.get('/v1/book/:symbol', async (req) => {
    const { symbol } = symbolParam.parse(req.params);
    const { depth } = z
      .object({ depth: z.coerce.number().int().min(1).max(500).default(20) })
      .parse(req.query);
    const book = exchange.book(symbol, depth);
    if (!book) throw new HttpError(404, 'unknown_instrument');
    return book;
  });

  app.get('/v1/trades/:symbol', async (req) => {
    const { symbol } = symbolParam.parse(req.params);
    if (!exchange.getInstrument(symbol)) throw new HttpError(404, 'unknown_instrument');
    const { limit } = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(req.query);
    return { symbol, trades: hub.recentTrades(symbol, limit) };
  });

  // ------------------------------------------------------------------ trading

  app.post('/v1/orders', async (req, reply) => {
    const accountId = account(req);
    const body = PlaceBody.parse(req.body);
    const result = await run({
      type: 'place',
      accountId,
      clientOrderId: body.clientOrderId ?? randomUUID(),
      symbol: body.symbol,
      side: body.side,
      kind: body.kind,
      ...(body.price !== undefined ? { price: body.price } : {}),
      qty: body.qty,
      tif: body.tif ?? (body.kind === 'market' ? 'IOC' : 'GTC'),
      postOnly: body.postOnly,
      stp: body.stp,
    });
    const rej = rejection(result.events);
    if (rej) return sendRejection(reply, result.seq, rej.reason);
    const accepted = result.events.find((e) => e.type === 'order_accepted')!;
    const final = result.events.filter((e) => e.type === 'order_updated' && e.orderId === result.seq).at(-1);
    const fills = result.events.filter((e) => e.type === 'trade');
    return reply.status(201).send({
      seq: result.seq,
      order: {
        ...accepted.order,
        status: final?.type === 'order_updated' ? final.status : 'open',
        filled: final?.type === 'order_updated' ? final.filled : 0,
        remaining: final?.type === 'order_updated' ? final.remaining : accepted.order.qty,
        ...(final?.type === 'order_updated' && final.reason ? { cancelReason: final.reason } : {}),
      },
      fills: fills.map((t) =>
        t.type === 'trade' ? { tradeId: t.tradeId, price: t.price, qty: t.qty, fee: t.takerFee } : t,
      ),
    });
  });

  app.get('/v1/orders', async (req) => ({ orders: exchange.openOrders(account(req)) }));

  app.get('/v1/orders/:id', async (req) => {
    const accountId = account(req);
    const { id } = orderIdParam.parse(req.params);
    const o = exchange.order(id);
    if (!o || o.accountId !== accountId) throw new HttpError(404, 'unknown_order', 'order is not open');
    return o;
  });

  app.delete('/v1/orders/:id', async (req, reply) => {
    const accountId = account(req);
    const { id } = orderIdParam.parse(req.params);
    const result = await run({ type: 'cancel', accountId, orderId: id });
    const rej = rejection(result.events);
    if (rej) return sendRejection(reply, result.seq, rej.reason);
    return { seq: result.seq, cancelled: id };
  });

  app.delete('/v1/orders', async (req) => {
    const accountId = account(req);
    const { symbol } = z.object({ symbol: z.string().optional() }).parse(req.query);
    const result = await run({ type: 'cancel_all', accountId, ...(symbol ? { symbol } : {}) });
    return {
      seq: result.seq,
      cancelled: result.events
        .filter((e) => e.type === 'order_updated')
        .map((e) => (e.type === 'order_updated' ? e.orderId : 0)),
    };
  });

  app.patch('/v1/orders/:id', async (req, reply) => {
    const accountId = account(req);
    const { id } = orderIdParam.parse(req.params);
    const body = AmendBody.parse(req.body);
    const result = await run({ type: 'amend', accountId, orderId: id, ...body });
    const rej = rejection(result.events);
    if (rej) return sendRejection(reply, result.seq, rej.reason);
    return {
      seq: result.seq,
      order: exchange.order(id) ?? null,
      events: result.events.filter((e) => e.type !== 'balance'),
    };
  });

  app.get('/v1/balances', async (req) => {
    const accountId = account(req);
    return { accountId, balances: exchange.balances(accountId) };
  });

  // ------------------------------------------------------------------ admin

  for (const kind of ['deposit', 'withdraw'] as const) {
    app.post(`/v1/admin/${kind}s`, async (req, reply) => {
      admin(req);
      const body = FundsBody.parse(req.body);
      const result = await run({ type: kind, ...body });
      const rej = rejection(result.events);
      if (rej) return sendRejection(reply, result.seq, rej.reason);
      return { seq: result.seq, balance: exchange.balances(body.accountId)[body.asset] };
    });
  }

  for (const kind of ['halt', 'resume'] as const) {
    app.post(`/v1/admin/instruments/:symbol/${kind}`, async (req, reply) => {
      admin(req);
      const { symbol } = symbolParam.parse(req.params);
      const result = await run({ type: kind, symbol });
      const rej = rejection(result.events);
      if (rej) return sendRejection(reply, result.seq, rej.reason);
      return { seq: result.seq, symbol, halted: kind === 'halt' };
    });
  }

  app.get('/v1/admin/verify', async (req) => {
    admin(req);
    await sequencer.drain();
    let invariants = 'ok';
    try {
      exchange.checkInvariants();
    } catch (err) {
      invariants = (err as Error).message;
    }
    return { seq: exchange.sequence, stateHash: exchange.stateHash(), invariants };
  });

  app.post('/v1/admin/snapshot', async (req) => {
    admin(req);
    await sequencer.drain();
    await sequencer.snapshotNow();
    return { seq: exchange.sequence, stateHash: exchange.stateHash() };
  });

  // ------------------------------------------------------------------ dev

  if (deps.allowDevEndpoints) {
    app.post('/v1/dev/accounts', async (req, reply) => {
      const body = DevAccountBody.parse(req.body ?? undefined);
      const accountId = `${body?.name ?? 'demo'}-${randomBytes(4).toString('hex')}`;
      // Seed with $1,000,000 and some of every base asset (in each asset's minor units).
      const scales = assetScales(exchange.instrumentList());
      const grants: Record<string, number> = {};
      for (const [asset, scale] of Object.entries(scales)) {
        grants[asset] = asset === 'USD' ? 1_000_000 * 10 ** scale : 100 * 10 ** scale;
      }
      for (const [asset, amount] of Object.entries(grants)) {
        await run({ type: 'deposit', accountId, asset, amount });
      }
      return reply
        .status(201)
        .send({ accountId, token: tokens.issue(accountId), balances: exchange.balances(accountId) });
    });
  }

  // ------------------------------------------------------------------ stream

  app.get('/v1/stream', { websocket: true }, (socket, req) => {
    const q = z
      .object({ symbols: z.string().default(''), token: z.string().optional() })
      .safeParse(req.query);
    if (!q.success) {
      socket.close(1008, 'bad query');
      return;
    }
    const symbols = q.data.symbols.split(',').filter(Boolean).slice(0, 20);
    let accountId: string | undefined;
    if (q.data.token) {
      accountId = tokens.verify(q.data.token) ?? undefined;
      if (!accountId) {
        socket.close(1008, 'invalid token');
        return;
      }
    }
    const send = (msg: StreamMessage) => {
      if (socket.readyState !== socket.OPEN) throw new Error('closed');
      // shed slow consumers instead of buffering unboundedly
      if (socket.bufferedAmount > 4 * 1024 * 1024) {
        socket.close(1013, 'slow consumer');
        throw new Error('slow consumer');
      }
      socket.send(JSON.stringify(msg));
    };
    const unsubscribe = hub.subscribe({ send }, symbols, accountId);
    socket.on('close', unsubscribe);
    socket.on('error', unsubscribe);
  });

  // ------------------------------------------------------------------ dashboard

  if (deps.webDist && existsSync(deps.webDist)) {
    await app.register(fastifyStatic, { root: deps.webDist, prefix: '/' });
  }

  return app;
}
