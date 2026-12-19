import { CfnOutput, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as msk from 'aws-cdk-lib/aws-msk';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { StrataBridgeConfig } from './config';
import { SecurityGroups } from './network-stack';

export interface DataStackProps extends StackProps {
  vpc: ec2.IVpc;
  sg: SecurityGroups;
}

/**
 * Stateful tier. Every secret has the same shape (username, password, host, port, dbname) so ECS can inject
 * individual fields, and so a real legacy database can be swapped in via `externalLegacyDbSecretArn`.
 */
export class DataStack extends Stack {
  /** Credentials for the legacy database (simulated RDS, or the imported external one). */
  readonly legacyDbSecret: secretsmanager.ISecret;
  readonly modernDbSecret: secretsmanager.ISecret;
  /** Least-privilege replication user Debezium connects as (created by the bootstrap task). */
  readonly debeziumSecret: secretsmanager.ISecret;
  /** Bearer token protecting the router's /admin API; shared with the control-plane UI proxy. */
  readonly adminTokenSecret: secretsmanager.ISecret;
  readonly redisEndpoint: string;
  /** Comma-separated TLS bootstrap brokers (port 9094). */
  readonly kafkaBootstrapTls: string;
  readonly kafkaReplication: number;

  constructor(scope: Construct, id: string, cfg: StrataBridgeConfig, props: DataStackProps) {
    super(scope, id, props);
    const { vpc, sg } = props;
    const z = cfg.sizing;
    const isolated = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // ------------------------------------------------------------ legacy database
    if (cfg.externalLegacy) {
      this.legacyDbSecret = secretsmanager.Secret.fromSecretCompleteArn(this, 'ExternalLegacyDbSecret', cfg.externalLegacy.dbSecretArn);
    } else {
      // Simulated legacy core database. Logical replication is what lets Debezium stream it without touching the legacy app.
      const legacyParams = new rds.ParameterGroup(this, 'LegacyParams', {
        engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
        description: 'wal_level=logical via rds.logical_replication',
        parameters: { 'rds.logical_replication': '1', max_replication_slots: '10', max_wal_senders: '10' },
      });
      const legacyDb = new rds.DatabaseInstance(this, 'LegacyDb', {
        engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
        instanceType: new ec2.InstanceType(z.legacyDbInstanceClass),
        vpc,
        vpcSubnets: isolated,
        securityGroups: [sg.legacyDb],
        credentials: rds.Credentials.fromGeneratedSecret('legacy', { secretName: `${cfg.prefix}/legacy-db` }),
        databaseName: 'legacy_db',
        parameterGroup: legacyParams,
        allocatedStorage: 20,
        maxAllocatedStorage: 200,
        storageType: rds.StorageType.GP3,
        storageEncrypted: true,
        multiAz: z.legacyDbMultiAz,
        publiclyAccessible: false,
        backupRetention: z.backupRetention,
        deletionProtection: z.deletionProtection,
        removalPolicy: z.removalPolicy,
        enablePerformanceInsights: cfg.stage === 'prod',
        cloudwatchLogsExports: ['postgresql'],
        autoMinorVersionUpgrade: true,
      });
      this.legacyDbSecret = legacyDb.secret!;
    }

    // ------------------------------------------------------------ modern database (Aurora Serverless v2)
    const readers = Array.from({ length: z.auroraReaders }, (_, i) => rds.ClusterInstance.serverlessV2(`Reader${i + 1}`, { scaleWithWriter: true }));
    const aurora = new rds.DatabaseCluster(this, 'ModernDb', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_16_6 }),
      credentials: rds.Credentials.fromGeneratedSecret('modern', { secretName: `${cfg.prefix}/modern-db` }),
      defaultDatabaseName: 'modern_db',
      writer: rds.ClusterInstance.serverlessV2('Writer'),
      readers,
      serverlessV2MinCapacity: z.auroraMinAcu,
      serverlessV2MaxCapacity: z.auroraMaxAcu,
      vpc,
      vpcSubnets: isolated,
      securityGroups: [sg.modernDb],
      storageEncrypted: true,
      backup: { retention: z.backupRetention },
      deletionProtection: z.deletionProtection,
      removalPolicy: z.removalPolicy === RemovalPolicy.RETAIN ? RemovalPolicy.SNAPSHOT : z.removalPolicy,
      cloudwatchLogsExports: ['postgresql'],
    });
    this.modernDbSecret = aurora.secret!;

    // ------------------------------------------------------------ secrets
    this.debeziumSecret = new secretsmanager.Secret(this, 'DebeziumDbSecret', {
      secretName: `${cfg.prefix}/debezium-db`,
      description: 'Replication user for the Debezium connector (created in the legacy DB by the bootstrap task)',
      generateSecretString: { secretStringTemplate: JSON.stringify({ username: 'debezium' }), generateStringKey: 'password', excludePunctuation: true, passwordLength: 32 },
      removalPolicy: z.removalPolicy,
    });
    this.adminTokenSecret = new secretsmanager.Secret(this, 'AdminToken', {
      secretName: `${cfg.prefix}/router-admin-token`,
      description: 'Bearer token for strangler-router /admin/* (used by the control-plane UI server side)',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: z.removalPolicy,
    });

    // ------------------------------------------------------------ Redis (router config, idempotency, ACL dedup)
    const redisSubnets = new elasticache.CfnSubnetGroup(this, 'RedisSubnets', {
      description: 'StrataBridge redis',
      subnetIds: vpc.selectSubnets(isolated).subnetIds,
    });
    const redis = new elasticache.CfnReplicationGroup(this, 'Redis', {
      replicationGroupDescription: 'StrataBridge router state, idempotency keys and ACL dedup cache',
      engine: 'redis',
      engineVersion: '7.1',
      cacheNodeType: z.redisNodeType,
      numCacheClusters: z.redisNodes,
      automaticFailoverEnabled: z.redisNodes > 1,
      multiAzEnabled: z.redisNodes > 1,
      atRestEncryptionEnabled: true,
      transitEncryptionEnabled: true, // clients must use TLS: rediss:// / spring.data.redis.ssl
      cacheSubnetGroupName: redisSubnets.ref,
      securityGroupIds: [sg.redis.securityGroupId],
      snapshotRetentionLimit: cfg.stage === 'prod' ? 7 : 0,
    });
    this.redisEndpoint = redis.attrPrimaryEndPointAddress;

    // ------------------------------------------------------------ Kafka (MSK, provisioned)
    const azCount = vpc.selectSubnets(isolated).subnetIds.length; // MSK places one broker group per client subnet
    if (z.brokers % azCount !== 0) {
      throw new Error(
        `MSK needs a broker count (${z.brokers}) that is a multiple of the AZ count (${azCount} subnets). ` +
          'Environment-agnostic synth only sees 2 AZs: run through `cdk deploy`/`cdk synth` with AWS credentials (account and region), or set CDK_DEFAULT_ACCOUNT/CDK_DEFAULT_REGION.',
      );
    }
    this.kafkaReplication = Math.min(3, z.brokers);
    const mskConfig = new msk.CfnConfiguration(this, 'MskConfig', {
      name: `${cfg.prefix}-${cfg.stage}-msk`,
      kafkaVersionsList: ['3.6.0'],
      serverProperties: [
        'auto.create.topics.enable=true', // legacy.dlq / modern.integration-events and Debezium topics
        `default.replication.factor=${this.kafkaReplication}`,
        `min.insync.replicas=${Math.max(1, this.kafkaReplication - 1)}`,
        'num.partitions=3',
        'unclean.leader.election.enable=false',
        'log.retention.hours=168',
      ].join('\n'),
    });
    const mskLogs = new logs.LogGroup(this, 'MskLogs', { retention: z.logRetention, removalPolicy: z.removalPolicy });
    const cluster = new msk.CfnCluster(this, 'Kafka', {
      clusterName: `${cfg.prefix}-${cfg.stage}`,
      kafkaVersion: '3.6.0',
      numberOfBrokerNodes: z.brokers,
      brokerNodeGroupInfo: {
        instanceType: z.brokerInstanceType,
        clientSubnets: vpc.selectSubnets(isolated).subnetIds, // one per AZ
        securityGroups: [sg.msk.securityGroupId],
        storageInfo: { ebsStorageInfo: { volumeSize: z.brokerStorageGiB } },
      },
      encryptionInfo: { encryptionInTransit: { clientBroker: 'TLS', inCluster: true } }, // at rest: AWS-managed key by default
      clientAuthentication: { unauthenticated: { enabled: true } }, // network-restricted by MskSg; see README for IAM/SASL hardening
      configurationInfo: { arn: mskConfig.attrArn, revision: 1 },
      enhancedMonitoring: cfg.stage === 'prod' ? 'PER_BROKER' : 'DEFAULT',
      loggingInfo: { brokerLogs: { cloudWatchLogs: { enabled: true, logGroup: mskLogs.logGroupName } } },
    });
    cluster.addResourceDependency(mskConfig);

    const brokers = new cr.AwsCustomResource(this, 'BootstrapBrokers', {
      onUpdate: {
        service: 'Kafka',
        action: 'getBootstrapBrokers',
        parameters: { ClusterArn: cluster.attrArn },
        physicalResourceId: cr.PhysicalResourceId.fromResponse('BootstrapBrokerStringTls'),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: [cluster.attrArn] }),
      installLatestAwsSdk: false,
    });
    brokers.node.addDependency(cluster);
    this.kafkaBootstrapTls = brokers.getResponseField('BootstrapBrokerStringTls');

    new CfnOutput(this, 'ModernDbEndpoint', { value: aurora.clusterEndpoint.hostname });
    new CfnOutput(this, 'KafkaBootstrapTls', { value: this.kafkaBootstrapTls });
    new CfnOutput(this, 'RedisEndpoint', { value: this.redisEndpoint });
  }
}
