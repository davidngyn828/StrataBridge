import { Kafka, logLevel } from 'kafkajs';
import { config } from './config';

export interface TopicLag {
  topic: string;
  group: string;
  lag: number;
}

export interface CdcStatus {
  at: string;
  connector: { name: string; state: string; taskState: string | null } | { error: string };
  forwardLag: TopicLag[];
  reverseLag: TopicLag[];
  totalLag: number;
  dlqDepth: number | null;
  error?: string;
}

const kafka = new Kafka({ clientId: 'reconciler-worker', brokers: config.kafkaBrokers, ssl: config.kafkaSsl, logLevel: logLevel.NOTHING, retry: { retries: 2 } });
const admin = kafka.admin();
let connected = false;

const lagFor = async (group: string, topics: string[]): Promise<TopicLag[]> => {
  const out: TopicLag[] = [];
  for (const topic of topics) {
    const [high, committed] = await Promise.all([
      admin.fetchTopicOffsets(topic),
      admin.fetchOffsets({ groupId: group, topics: [topic] }),
    ]);
    const done = new Map((committed[0]?.partitions ?? []).map((p) => [p.partition, Number(p.offset)]));
    let lag = 0;
    for (const p of high) {
      const c = done.get(p.partition);
      // -1 = nothing committed yet: the whole partition is outstanding.
      lag += Number(p.high) - (c === undefined || c < 0 ? Number(p.low) : c);
    }
    out.push({ topic, group, lag });
  }
  return out;
};

export const readCdcStatus = async (): Promise<CdcStatus> => {
  const status: CdcStatus = { at: new Date().toISOString(), connector: { error: 'unknown' }, forwardLag: [], reverseLag: [], totalLag: 0, dlqDepth: null };
  try {
    const res = await fetch(`${config.connectUrl}/connectors/legacy-postgres-connector/status`, { signal: AbortSignal.timeout(2000) });
    const j: any = await res.json();
    status.connector = res.ok
      ? { name: j.name, state: j.connector?.state ?? 'UNKNOWN', taskState: j.tasks?.[0]?.state ?? null }
      : { error: `HTTP ${res.status}` };
  } catch (e) {
    status.connector = { error: String((e as Error).message) };
  }
  try {
    if (!connected) {
      await admin.connect();
      connected = true;
    }
    status.forwardLag = await lagFor('acl-service', ['legacy.public.acct_ldgr', 'legacy.public.cust_mstr']);
    status.reverseLag = await lagFor('acl-service', ['modern.integration-events']);
    status.totalLag = [...status.forwardLag, ...status.reverseLag].reduce((s, t) => s + t.lag, 0);
    const dlq = await admin.fetchTopicOffsets('legacy.dlq');
    status.dlqDepth = dlq.reduce((s, p) => s + (Number(p.high) - Number(p.low)), 0);
  } catch (e) {
    connected = false;
    status.error = String((e as Error).message);
  }
  return status;
};
