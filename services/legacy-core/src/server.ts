import Fastify from 'fastify';
import { config } from './config';
import { pool } from './db';
import { simulateLatency } from './latency';
import { applySync, getAccount, postTxn, reply, RSP, validate, validateSync } from './txn';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

// Health is exempt from simulated latency so orchestrators stay fast.
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return { status: 'UP' };
  } catch {
    return res.code(503).send({ status: 'DOWN' });
  }
});

app.get<{ Params: { id: string } }>('/legacy/acct/:id', async (req, res) => {
  await simulateLatency();
  const id = req.params.id;
  if (!/^[A-Z0-9]{1,12}$/.test(id)) {
    const r = reply(RSP.BAD_REQUEST, { DETAIL: 'ACCT_ID INVALID' });
    return res.code(r.http).send(r.body);
  }
  const r = await getAccount(id);
  return res.code(r.http).send(r.body);
});

app.post('/legacy/txn', async (req, res) => {
  await simulateLatency();
  const v = validate(req.body);
  if ('rsp' in v) {
    const r = reply(v.rsp, { DETAIL: v.detail });
    return res.code(r.http).send(r.body);
  }
  const r = await postTxn(v.req);
  return res.code(r.http).send(r.body);
});

// Reverse-sync feed from the modern ledger (Phase 3). Tags rows LST_UPDT_SRC='MOD'.
app.post('/legacy/sync', async (req, res) => {
  await simulateLatency();
  const v = validateSync(req.body);
  if ('rsp' in v) {
    const r = reply(v.rsp, { DETAIL: v.detail });
    return res.code(r.http).send(r.body);
  }
  const r = await applySync(v.req);
  return res.code(r.http).send(r.body);
});

// Malformed JSON etc. -> legacy-style format error rather than Fastify's default shape.
app.setErrorHandler((err, _req, res) => {
  const status = (err as { statusCode?: number }).statusCode ?? 500;
  if (status >= 400 && status < 500) {
    const r = reply(RSP.BAD_REQUEST, { DETAIL: 'MALFORMED REQUEST' });
    return res.code(r.http).send(r.body);
  }
  app.log.error(err);
  const r = reply(RSP.SYSTEM_ERROR);
  return res.code(r.http).send(r.body);
});

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

app.listen({ port: config.port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
