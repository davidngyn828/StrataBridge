import { App, RemovalPolicy } from 'aws-cdk-lib';
import { Duration } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';

export type Stage = 'dev' | 'prod';
export type EdgeAuth = 'iam' | 'jwt' | 'none';

/** Everything that differs between environments. Resource shapes live in the stacks; numbers live here. */
export interface Sizing {
  maxAzs: number;
  natGateways: number;
  brokers: number; // must be a multiple of maxAzs
  brokerInstanceType: string;
  brokerStorageGiB: number;
  auroraMinAcu: number;
  auroraMaxAcu: number;
  auroraReaders: number;
  legacyDbInstanceClass: string;
  legacyDbMultiAz: boolean;
  redisNodeType: string;
  redisNodes: number;
  desired: { modernLedger: number; acl: number; router: number; reconciler: number; ui: number; legacyCore: number };
  logRetention: RetentionDays;
  backupRetention: Duration;
  removalPolicy: RemovalPolicy;
  deletionProtection: boolean;
}

export interface StrataBridgeConfig {
  stage: Stage;
  /** Stack-name prefix and resource-name stem. */
  prefix: string;
  sizing: Sizing;
  edge: { auth: EdgeAuth; jwtIssuer?: string; jwtAudience?: string[]; throttleRps: number; throttleBurst: number };
  controlPlane: { public: boolean; allowedCidrs: string[]; certificateArn?: string };
  /** When set, the legacy side is a real system (e.g. mainframe over Direct Connect), so no simulated legacy is deployed. */
  externalLegacy?: { dbSecretArn: string; apiUrl: string };
  alarmEmail?: string;
}

const SIZING: Record<Stage, Sizing> = {
  dev: {
    maxAzs: 2,
    natGateways: 1,
    brokers: 2,
    brokerInstanceType: 'kafka.t3.small',
    brokerStorageGiB: 20,
    auroraMinAcu: 0.5,
    auroraMaxAcu: 4,
    auroraReaders: 0,
    legacyDbInstanceClass: 't4g.small',
    legacyDbMultiAz: false,
    redisNodeType: 'cache.t4g.small',
    redisNodes: 1,
    desired: { modernLedger: 1, acl: 1, router: 1, reconciler: 1, ui: 1, legacyCore: 1 },
    logRetention: RetentionDays.ONE_WEEK,
    backupRetention: Duration.days(1),
    removalPolicy: RemovalPolicy.DESTROY,
    deletionProtection: false,
  },
  prod: {
    maxAzs: 3,
    natGateways: 3,
    brokers: 3,
    brokerInstanceType: 'kafka.m5.large',
    brokerStorageGiB: 200,
    auroraMinAcu: 1,
    auroraMaxAcu: 16,
    auroraReaders: 1,
    legacyDbInstanceClass: 'm6g.large',
    legacyDbMultiAz: true,
    redisNodeType: 'cache.t4g.medium',
    redisNodes: 2,
    // acl <= partitions (3): extra consumers would sit idle. reconciler/ui are singletons by design.
    desired: { modernLedger: 2, acl: 3, router: 2, reconciler: 1, ui: 1, legacyCore: 2 },
    logRetention: RetentionDays.THREE_MONTHS,
    backupRetention: Duration.days(14),
    removalPolicy: RemovalPolicy.RETAIN,
    deletionProtection: true,
  },
};

const str = (app: App, key: string): string | undefined => {
  const v = app.node.tryGetContext(key);
  return v === undefined || v === null || v === '' ? undefined : String(v);
};

/**
 * Reads CDK context (`cdk deploy -c key=value`, or cdk.json). Fails fast, at synth time, on combinations
 * that would deploy something unsafe or broken, rather than letting CloudFormation discover them.
 */
export function loadConfig(app: App): StrataBridgeConfig {
  const stage = (str(app, 'stage') ?? 'dev') as Stage;
  if (stage !== 'dev' && stage !== 'prod') throw new Error(`context 'stage' must be dev or prod, got '${stage}'`);

  const authRaw = str(app, 'edgeAuth') ?? 'iam';
  if (!['iam', 'jwt', 'none'].includes(authRaw)) throw new Error(`context 'edgeAuth' must be iam, jwt or none, got '${authRaw}'`);
  const auth = authRaw as EdgeAuth;
  const jwtIssuer = str(app, 'jwtIssuer');
  const jwtAudience = str(app, 'jwtAudience')?.split(',').map((s) => s.trim());
  if (auth === 'jwt' && (!jwtIssuer || !jwtAudience?.length)) {
    throw new Error("edgeAuth=jwt requires context 'jwtIssuer' and 'jwtAudience' (comma separated)");
  }
  if (auth === 'none' && stage === 'prod') {
    throw new Error("edgeAuth=none is not allowed with stage=prod: the edge API moves money");
  }

  const isPublic = str(app, 'publicControlPlane') === 'true';
  const allowedCidrs = (str(app, 'controlPlaneCidrs') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const certificateArn = str(app, 'controlPlaneCertificateArn');
  if (isPublic) {
    if (allowedCidrs.length === 0) throw new Error("publicControlPlane=true requires context 'controlPlaneCidrs' (comma separated CIDRs)");
    if (allowedCidrs.some((c) => c === '0.0.0.0/0' || c === '::/0')) throw new Error('controlPlaneCidrs must not be open to the world: it can cut live traffic over');
    if (!certificateArn) throw new Error("publicControlPlane=true requires context 'controlPlaneCertificateArn' so the admin UI is served over HTTPS");
  }

  const extSecret = str(app, 'externalLegacyDbSecretArn');
  const extApi = str(app, 'externalLegacyApiUrl');
  if (!!extSecret !== !!extApi) throw new Error("externalLegacyDbSecretArn and externalLegacyApiUrl must be provided together");

  return {
    stage,
    prefix: str(app, 'prefix') ?? 'StrataBridge',
    sizing: SIZING[stage],
    edge: { auth, jwtIssuer, jwtAudience, throttleRps: stage === 'prod' ? 500 : 50, throttleBurst: stage === 'prod' ? 1000 : 100 },
    controlPlane: { public: isPublic, allowedCidrs, certificateArn },
    externalLegacy: extSecret && extApi ? { dbSecretArn: extSecret, apiUrl: extApi } : undefined,
    alarmEmail: str(app, 'alarmEmail'),
  };
}
