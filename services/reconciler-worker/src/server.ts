import Fastify from 'fastify';
import { readCdcStatus, type CdcStatus } from './cdc';
import { config } from './config';
import { LoadGenerator, validateLoadConfig } from './load';
import { Reconciler } from './reconciler';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
const reconciler = new Reconciler();
const load = new LoadGenerator();

let cdc: CdcStatus | null = null;
reconciler.lagProvider = () => cdc?.totalLag ?? 0;
const pollCdc = () => void readCdcStatus().then((s) => (cdc = s)).catch(() => undefined);

app.get('/health', async () => ({ status: 'UP', lastParityRun: reconciler.latest?.at ?? null, lastError: reconciler.lastError }));

app.get('/parity', async (_req, res) => {
  if (!reconciler.latest) return res.code(503).send({ code: 'not-ready', detail: 'first parity run has not completed' });
  return { ...reconciler.latest, intervalMs: config.parityIntervalMs, lastError: reconciler.lastError };
});
app.get('/parity/history', async () => ({ points: reconciler.history }));
app.post('/parity/run', async () => reconciler.run());

app.get('/cdc', async (_req, res) => (cdc ? cdc : res.code(503).send({ code: 'not-ready', detail: 'first CDC probe has not completed' })));

app.get('/load/status', async () => load.status());
app.post('/load/start', async (req, res) => {
  const cfg = validateLoadConfig(req.body ?? {});
  if (typeof cfg === 'string') return res.code(400).send({ code: 'invalid-request', detail: cfg });
  load.start(cfg);
  return load.status();
});
app.post('/load/stop', async () => {
  load.stop();
  return load.status();
});

app.setErrorHandler((e, _req, reply) => {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  if (status >= 400 && status < 500) return reply.code(status).send({ code: 'invalid-request', detail: 'malformed request' });
  app.log.error(e);
  return reply.code(500).send({ code: 'internal-error', detail: 'unexpected error' });
});

const shutdown = async () => {
  load.stop();
  reconciler.stop();
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

app.listen({ port: config.port, host: '0.0.0.0' }).then(() => {
  reconciler.start();
  pollCdc();
  setInterval(pollCdc, config.cdcPollMs);
}).catch((e) => {
  app.log.error(e);
  process.exit(1);
});
