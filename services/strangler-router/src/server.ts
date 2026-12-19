import { createHash, randomUUID } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { CircuitBreaker } from './breaker';
import { config } from './config';
import { compare } from './diff';
import { IdempotencyStore } from './idempotency';
import { ModeStore } from './modeStore';
import { Stats, Telemetry } from './observability';
import { decide } from './routing';
import { CAPABILITIES, MODES, type AccountView, type Capability, type EdgeError, type Mode, type Route, type TransferView, type UpstreamResult } from './types';
import { legacy } from './upstreams/legacy';
import { modern } from './upstreams/modern';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, genReqId: (req) => String(req.headers['x-request-id'] ?? randomUUID()) });
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false });
redis.on('error', (e) => app.log.warn({ err: e.message }, 'redis error'));

const modes = new ModeStore(redis);
const idem = new IdempotencyStore(redis);
const telemetry = new Telemetry(redis);
const breaker = new CircuitBreaker(config.breaker);
const stats = new Stats();

const ACCT_RE = /^[A-Z0-9]{1,12}$/;
const err = (status: number, code: string, detail: string) => ({ status, body: { code, detail } as EdgeError });

// ------------------------------------------------------------------ helpers

const send = (reply: FastifyReply, status: number, body: unknown, headers: Record<string, string>) => {
  for (const [k, v] of Object.entries(headers)) reply.header(k, v);
  return reply.code(status).send(body);
};

/** Feeds a live modern call into the breaker; on trip, snaps every capability back to LEGACY_ONLY. */
const observeModernLive = (res: UpstreamResult<unknown>) => {
  stats.observe('modern', res.latencyMs, res.failure !== undefined);
  const reason = breaker.record(res.latencyMs, res.failure);
  if (reason) {
    app.log.error({ reason }, 'CIRCUIT BREAKER TRIPPED: rolling back to LEGACY_ONLY');
    void modes.setAll('LEGACY_ONLY', 0, `circuit-breaker: ${reason}`).catch((e) => app.log.error({ err: e.message }, 'rollback write failed'));
    void telemetry.event('breaker-tripped', { reason });
  }
};

const shadowSide = (r: UpstreamResult<unknown>) => ({ status: r.status, latencyMs: r.latencyMs, failure: r.failure, body: r.body });

/** Detached: never delays or alters the client response. */
const recordShadow = (
  capability: Capability,
  requestId: string,
  subject: string,
  legacyRes: UpstreamResult<unknown>,
  modernP: Promise<UpstreamResult<unknown>>,
) => {
  modernP
    .then(async (m) => {
      stats.observe('modern', m.latencyMs, m.failure !== undefined);
      const d = compare(capability, legacyRes, m);
      await telemetry.recordDiff({ ...d, capability, requestId, subject, legacy: shadowSide(legacyRes), modern: shadowSide(m) });
    })
    .catch((e) => app.log.warn({ err: String(e) }, 'shadow recording failed'));
};

const headersFor = (route: Route, mode: Mode, requestId: string, extra: Record<string, string> = {}) => ({
  'x-routed-to': route,
  'x-migration-mode': mode,
  'x-request-id': requestId,
  ...extra,
});

// ------------------------------------------------------------------ edge API

app.get('/health', async (_req, res) => {
  try {
    await redis.ping();
    return { status: 'UP' };
  } catch {
    return res.code(503).send({ status: 'DOWN', detail: 'redis unreachable' });
  }
});

app.get<{ Params: { id: string } }>('/api/v1/accounts/:id', async (req, reply) => {
  const id = req.params.id;
  const rid = String(req.id);
  if (!ACCT_RE.test(id)) {
    const e = err(400, 'invalid-request', 'account id must be 1-12 chars of A-Z0-9');
    return send(reply, e.status, e.body, { 'x-request-id': rid });
  }

  const cfg = await modes.get('accounts');
  const d = decide(cfg, id);
  const shadowP = d.shadow ? modern.getAccount(id) : undefined;

  let served: Route = d.primary;
  let res: UpstreamResult<AccountView>;
  let fellBack = false;
  if (d.primary === 'legacy') {
    res = await legacy.getAccount(id);
    stats.observe('legacy', res.latencyMs, res.failure !== undefined);
  } else {
    res = await modern.getAccount(id);
    observeModernLive(res);
    if (res.failure) {
      // Reads are side-effect free, so a degraded modern side never has to fail the client.
      res = await legacy.getAccount(id);
      stats.observe('legacy', res.latencyMs, res.failure !== undefined);
      served = 'legacy';
      fellBack = true;
      stats.fallbacks++;
    }
  }
  if (shadowP) recordShadow('accounts', rid, id, res, shadowP);
  stats.served_('accounts', served);
  return send(reply, res.status, res.body, headersFor(served, cfg.mode, rid, fellBack ? { 'x-fallback': 'legacy' } : {}));
});

interface TransferBody {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
}

const parseTransfer = (b: unknown): TransferBody | string => {
  if (typeof b !== 'object' || b === null) return 'body must be a JSON object';
  const o = b as Record<string, unknown>;
  if (typeof o.fromAccountId !== 'string' || !ACCT_RE.test(o.fromAccountId)) return 'fromAccountId must be 1-12 chars of A-Z0-9';
  if (typeof o.toAccountId !== 'string' || !ACCT_RE.test(o.toAccountId)) return 'toAccountId must be 1-12 chars of A-Z0-9';
  if (typeof o.amountCents !== 'number' || !Number.isSafeInteger(o.amountCents) || o.amountCents < 1) return 'amountCents must be a positive integer';
  return { fromAccountId: o.fromAccountId, toAccountId: o.toAccountId, amountCents: o.amountCents };
};

app.post('/api/v1/transfers', async (req: FastifyRequest, reply) => {
  const rid = String(req.id);
  const bad = (status: number, code: string, detail: string) => {
    const e = err(status, code, detail);
    return send(reply, e.status, e.body, { 'x-request-id': rid });
  };

  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 1 || key.length > 128) return bad(400, 'missing-header', "header 'Idempotency-Key' (1-128 chars) is required");
  const body = parseTransfer(req.body);
  if (typeof body === 'string') return bad(400, 'invalid-request', body);

  const cfg = await modes.get('transfers');
  let d = decide(cfg, body.fromAccountId);
  const hash = createHash('sha256').update(`${body.fromAccountId}|${body.toAccountId}|${body.amountCents}`).digest('hex');

  let begin;
  try {
    begin = await idem.begin(key, hash, d.primary);
  } catch (e) {
    // Without the idempotency store we cannot promise exactly-once; refuse rather than risk a double debit.
    app.log.error({ err: String(e) }, 'idempotency store unavailable');
    return bad(503, 'idempotency-unavailable', 'cannot guarantee idempotency right now; retry shortly');
  }
  switch (begin.kind) {
    case 'conflict':
      return bad(422, 'idempotency-key-reuse', 'Idempotency-Key was already used with a different request');
    case 'inflight':
      return bad(409, 'request-in-progress', 'a request with this Idempotency-Key is still being processed');
    case 'replay':
      stats.replays++;
      return send(reply, 200, begin.response.body, headersFor(begin.route, cfg.mode, rid, { 'idempotent-replayed': 'true' }));
    case 'ambiguous':
      // A previous attempt may have executed on that backend: retry there (it dedupes), whatever the mode is now.
      d = { primary: begin.route, shadow: false };
      break;
    case 'new':
      break;
  }

  const shadowP = d.shadow ? modern.transfer(null, body, true) : undefined; // started first: sees pre-transfer state

  let served: Route = d.primary;
  let res: UpstreamResult<TransferView>;
  let fellBack = false;
  if (d.primary === 'legacy') {
    res = await legacy.transfer(key, body);
    stats.observe('legacy', res.latencyMs, res.failure !== undefined);
  } else {
    res = await modern.transfer(key, body);
    observeModernLive(res);
    if (res.failure && res.notExecuted) {
      // Provably never ran (connection refused / 503): safe to execute on legacy under the same key.
      res = await legacy.transfer(key, body);
      stats.observe('legacy', res.latencyMs, res.failure !== undefined);
      served = 'legacy';
      fellBack = true;
      stats.fallbacks++;
    }
  }

  if (res.ok) {
    const stored = { status: 201, body: res.body };
    await idem.complete(key, hash, served, stored).catch((e) => app.log.error({ err: String(e) }, 'failed to store idempotent response'));
  } else if (res.failure) {
    // Outcome unknown: pin retries to the backend that may have executed it.
    await idem.markAmbiguous(key, hash, served).catch(() => undefined);
  } else {
    await idem.release(key).catch(() => undefined); // business rejection: a corrected retry may proceed
  }

  if (shadowP) recordShadow('transfers', rid, `${body.fromAccountId}->${body.toAccountId}`, res, shadowP);
  stats.served_('transfers', served);
  return send(reply, res.ok ? 201 : res.status, res.body, headersFor(served, cfg.mode, rid, {
    'idempotent-replayed': 'false',
    ...(fellBack ? { 'x-fallback': 'legacy' } : {}),
  }));
});

// ------------------------------------------------------------------ admin / control plane API

app.addHook('onRequest', async (req, reply) => {
  if (!req.url.startsWith('/admin') || !config.adminToken) return;
  if (req.headers.authorization !== `Bearer ${config.adminToken}`) {
    return reply.code(401).send({ code: 'unauthorized', detail: 'missing or invalid admin token' });
  }
});

app.get('/admin/config', async () => ({ capabilities: await modes.getAll(), breaker: breaker.snapshot() }));

const applyConfig = async (caps: readonly Capability[], b: any, reply: FastifyReply) => {
  const mode = b?.mode as Mode;
  const pct = b?.canaryPercent ?? (mode === 'CANARY_SPLIT' ? 0 : 0);
  if (!MODES.includes(mode)) return reply.code(400).send({ code: 'invalid-request', detail: `mode must be one of ${MODES.join(', ')}` });
  try {
    for (const c of caps) await modes.set(c, mode, pct, String(b?.reason ?? 'admin'));
  } catch (e) {
    return reply.code(400).send({ code: 'invalid-request', detail: (e as Error).message });
  }
  // An operator re-enabling modern traffic clears a previous trip so the window starts fresh.
  if (mode !== 'LEGACY_ONLY') breaker.reset();
  await telemetry.event('config-changed', { capabilities: caps, mode, canaryPercent: pct, reason: b?.reason ?? 'admin' });
  return { capabilities: await modes.getAll(), breaker: breaker.snapshot() };
};

app.put<{ Params: { capability: string } }>('/admin/config/:capability', async (req, reply) => {
  const cap = req.params.capability as Capability;
  if (!CAPABILITIES.includes(cap)) return reply.code(404).send({ code: 'not-found', detail: `capability must be one of ${CAPABILITIES.join(', ')}` });
  return applyConfig([cap], req.body, reply);
});

/** Convenience: set every capability at once (what the control-plane slider uses). */
app.put('/admin/config', async (req, reply) => applyConfig(CAPABILITIES, req.body, reply));

app.get('/admin/stats', async () => ({
  router: stats.snapshot(),
  breaker: breaker.snapshot(),
  shadow: await telemetry.shadowCounts(),
}));

app.get<{ Querystring: { limit?: string; mismatchesOnly?: string } }>('/admin/diffs', async (req) => ({
  diffs: await telemetry.diffs(Number(req.query.limit ?? 50) || 50, req.query.mismatchesOnly === 'true'),
}));

app.delete('/admin/diffs', async () => {
  await telemetry.clearShadow();
  return { cleared: true };
});

app.get<{ Querystring: { limit?: string } }>('/admin/events', async (req) => ({ events: await telemetry.events(Number(req.query.limit ?? 50) || 50) }));

app.post('/admin/breaker/reset', async () => {
  breaker.reset();
  return breaker.snapshot();
});

// ------------------------------------------------------------------ lifecycle

app.setErrorHandler((e, _req, reply) => {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  if (status >= 400 && status < 500) return reply.code(status).send({ code: 'invalid-request', detail: 'malformed request' });
  app.log.error(e);
  return reply.code(500).send({ code: 'internal-error', detail: 'unexpected error' });
});

const shutdown = async () => {
  await app.close();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

app.listen({ port: config.port, host: '0.0.0.0' }).catch((e) => {
  app.log.error(e);
  process.exit(1);
});
