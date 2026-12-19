import * as path from 'node:path';
import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { StrataBridgeConfig } from './config';
import { DataStack } from './data-stack';
import { PORTS, SecurityGroups } from './network-stack';

const REPO = path.resolve(__dirname, '../../..');
const NAMESPACE = 'stratabridge.local';
const AMD64 = ecr_assets.Platform.LINUX_AMD64; // build for Fargate x86_64 even when deploying from an Apple-silicon laptop

export interface PlatformStackProps extends StackProps {
  vpc: ec2.IVpc;
  sg: SecurityGroups;
  data: DataStack;
}

interface ServiceSpec {
  name: string;
  image: ecs.ContainerImage;
  port: number;
  cpu: number;
  memoryMiB: number;
  desired: number;
  env?: Record<string, string>;
  secrets?: Record<string, ecs.Secret>;
  /** Shell command run inside the container; must exit 0 when healthy. */
  healthCmd: string;
  startPeriod?: Duration;
}

/** ECS Fargate cluster, one service per StrataBridge component, service discovery, and the two load balancers. */
export class PlatformStack extends Stack {
  readonly cluster: ecs.Cluster;
  readonly routerListener: elbv2.ApplicationListener;
  readonly uiAlb: elbv2.ApplicationLoadBalancer;
  readonly routerAlb: elbv2.ApplicationLoadBalancer;

  constructor(scope: Construct, id: string, cfg: StrataBridgeConfig, props: PlatformStackProps) {
    super(scope, id, props);
    const { vpc, sg, data } = props;
    const z = cfg.sizing;
    const privateSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
    const ext = cfg.externalLegacy;

    this.cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: `${cfg.prefix}-${cfg.stage}`,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
      defaultCloudMapNamespace: { name: NAMESPACE, type: servicediscovery.NamespaceType.DNS_PRIVATE, vpc },
    });

    const url = (svc: string, port: number) => `http://${svc}.${NAMESPACE}:${port}`;
    const dbSecrets = (secret: secretsmanager.ISecret, prefix: string): Record<string, ecs.Secret> => ({
      [`${prefix}HOST`]: ecs.Secret.fromSecretsManager(secret, 'host'),
      [`${prefix}PORT`]: ecs.Secret.fromSecretsManager(secret, 'port'),
      [`${prefix}NAME`]: ecs.Secret.fromSecretsManager(secret, 'dbname'),
      [`${prefix}USER`]: ecs.Secret.fromSecretsManager(secret, 'username'),
      [`${prefix}PASSWORD`]: ecs.Secret.fromSecretsManager(secret, 'password'),
    });
    const asset = (dir: string) => ecs.ContainerImage.fromAsset(path.join(REPO, dir), { platform: AMD64 });

    const legacyApi = ext ? ext.apiUrl : url('legacy-core', PORTS.legacyCore);
    const modernApi = url('modern-ledger', PORTS.modernLedger);
    const routerApi = url('strangler-router', PORTS.router);
    const kafka = data.kafkaBootstrapTls;
    const springKafka = { KAFKA_BOOTSTRAP_SERVERS: kafka, SPRING_KAFKA_SECURITY_PROTOCOL: 'SSL' };
    const adminToken = ecs.Secret.fromSecretsManager(data.adminTokenSecret);

    // -------------------------------------------------------------------- helper
    const logGroup = (name: string) => new logs.LogGroup(this, `${name}-logs`, { logGroupName: `/stratabridge/${cfg.stage}/${name}`, retention: z.logRetention, removalPolicy: z.removalPolicy });

    const taskDef = (name: string, cpu: number, memoryMiB: number) =>
      new ecs.FargateTaskDefinition(this, `${name}-task`, {
        cpu,
        memoryLimitMiB: memoryMiB,
        runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      });

    const service = (s: ServiceSpec): ecs.FargateService => {
      const td = taskDef(s.name, s.cpu, s.memoryMiB);
      td.addContainer('app', {
        image: s.image,
        containerName: s.name,
        portMappings: [{ containerPort: s.port }],
        environment: s.env,
        secrets: s.secrets,
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: s.name, logGroup: logGroup(s.name) }),
        healthCheck: { command: ['CMD-SHELL', s.healthCmd], interval: Duration.seconds(15), timeout: Duration.seconds(5), retries: 3, startPeriod: s.startPeriod ?? Duration.seconds(30) },
        stopTimeout: Duration.seconds(30),
        readonlyRootFilesystem: false, // JVM and Node write temp files; hardened images are a follow-up
      });
      return new ecs.FargateService(this, `${s.name}-svc`, {
        cluster: this.cluster,
        serviceName: s.name,
        taskDefinition: td,
        desiredCount: s.desired,
        securityGroups: [sg.app],
        vpcSubnets: privateSubnets,
        assignPublicIp: false,
        minHealthyPercent: s.desired > 1 ? 100 : 0,
        maxHealthyPercent: 200,
        circuitBreaker: { rollback: true }, // a bad image rolls itself back
        cloudMapOptions: { name: s.name, dnsRecordType: servicediscovery.DnsRecordType.A, dnsTtl: Duration.seconds(10) },
        enableExecuteCommand: false,
      });
    };
    const wget = (port: number, p = '/health') => `wget -qO- http://127.0.0.1:${port}${p} >/dev/null`;

    // -------------------------------------------------------------------- legacy core (simulated only)
    if (!ext) {
      service({
        name: 'legacy-core', image: asset('services/legacy-core'), port: PORTS.legacyCore, cpu: 256, memoryMiB: 512, desired: z.desired.legacyCore,
        env: { PORT: String(PORTS.legacyCore), DB_SSL: 'true', LEGACY_MIN_LATENCY_MS: '150', LEGACY_MAX_LATENCY_MS: '300' },
        secrets: dbSecrets(data.legacyDbSecret, 'DB_'),
        healthCmd: wget(PORTS.legacyCore),
      });
    }

    // -------------------------------------------------------------------- modern ledger
    const modernLedger = service({
      name: 'modern-ledger', image: asset('services/modern-ledger'), port: PORTS.modernLedger, cpu: 512, memoryMiB: 1024, desired: z.desired.modernLedger,
      env: { ...springKafka, DB_PARAMS: '?sslmode=require' },
      secrets: {
        DB_HOST: ecs.Secret.fromSecretsManager(data.modernDbSecret, 'host'),
        DB_PORT: ecs.Secret.fromSecretsManager(data.modernDbSecret, 'port'),
        DB_NAME: ecs.Secret.fromSecretsManager(data.modernDbSecret, 'dbname'),
        SPRING_DATASOURCE_USERNAME: ecs.Secret.fromSecretsManager(data.modernDbSecret, 'username'),
        SPRING_DATASOURCE_PASSWORD: ecs.Secret.fromSecretsManager(data.modernDbSecret, 'password'),
      },
      healthCmd: wget(PORTS.modernLedger, '/actuator/health'),
      startPeriod: Duration.seconds(90), // Flyway + JVM warm-up
    });
    if (cfg.stage === 'prod') {
      modernLedger.autoScaleTaskCount({ minCapacity: z.desired.modernLedger, maxCapacity: z.desired.modernLedger * 3 }).scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    }

    // -------------------------------------------------------------------- Debezium (Kafka Connect) on Fargate
    const rf = String(data.kafkaReplication);
    const tlsToBrokers = Object.fromEntries(['', 'PRODUCER_', 'CONSUMER_', 'ADMIN_'].map((p) => [`CONNECT_${p}SECURITY_PROTOCOL`, 'SSL']));
    service({
      name: 'debezium-connect', image: ecs.ContainerImage.fromRegistry('quay.io/debezium/connect:2.7'), port: PORTS.debezium, cpu: 1024, memoryMiB: 2048, desired: 1,
      env: {
        BOOTSTRAP_SERVERS: kafka, GROUP_ID: 'stratabridge-connect',
        CONFIG_STORAGE_TOPIC: '_connect_configs', OFFSET_STORAGE_TOPIC: '_connect_offsets', STATUS_STORAGE_TOPIC: '_connect_status',
        CONFIG_STORAGE_REPLICATION_FACTOR: rf, OFFSET_STORAGE_REPLICATION_FACTOR: rf, STATUS_STORAGE_REPLICATION_FACTOR: rf,
        ...tlsToBrokers,
      },
      healthCmd: `curl -sf http://localhost:${PORTS.debezium}/connectors >/dev/null`,
      startPeriod: Duration.seconds(120),
    });

    // -------------------------------------------------------------------- ACL (forward CDC + reverse sync)
    service({
      name: 'acl-service', image: asset('services/acl-service'), port: PORTS.acl, cpu: 512, memoryMiB: 1024, desired: z.desired.acl,
      env: {
        ...springKafka,
        REDIS_HOST: data.redisEndpoint, REDIS_PORT: '6379', SPRING_DATA_REDIS_SSL_ENABLED: 'true',
        MODERN_LEDGER_URL: modernApi, LEGACY_URL: legacyApi,
      },
      healthCmd: wget(PORTS.acl, '/actuator/health'),
      startPeriod: Duration.seconds(90),
    });

    // -------------------------------------------------------------------- strangler router (behind the internal ALB)
    const router = service({
      name: 'strangler-router', image: asset('services/strangler-router'), port: PORTS.router, cpu: 256, memoryMiB: 512, desired: z.desired.router,
      env: { PORT: String(PORTS.router), REDIS_URL: `rediss://${data.redisEndpoint}:6379`, LEGACY_URL: legacyApi, MODERN_URL: modernApi },
      secrets: { ADMIN_TOKEN: adminToken },
      healthCmd: wget(PORTS.router),
    });
    if (cfg.stage === 'prod') {
      router.autoScaleTaskCount({ minCapacity: z.desired.router, maxCapacity: z.desired.router * 3 }).scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    }

    // -------------------------------------------------------------------- reconciler worker (singleton)
    service({
      name: 'reconciler-worker', image: asset('services/reconciler-worker'), port: PORTS.reconciler, cpu: 256, memoryMiB: 512, desired: 1,
      env: {
        PORT: String(PORTS.reconciler), DB_SSL: 'true', KAFKA_SSL: 'true', KAFKA_BROKERS: kafka,
        EDGE_URL: routerApi, LEGACY_URL: legacyApi, CONNECT_URL: url('debezium-connect', PORTS.debezium),
      },
      secrets: { ...dbSecrets(data.legacyDbSecret, 'LEGACY_DB_'), ...dbSecrets(data.modernDbSecret, 'MODERN_DB_') },
      healthCmd: wget(PORTS.reconciler),
    });

    // -------------------------------------------------------------------- control-plane UI
    const ui = service({
      name: 'control-plane-ui', image: asset('apps/control-plane-ui'), port: PORTS.ui, cpu: 256, memoryMiB: 512, desired: z.desired.ui,
      env: { ROUTER_URL: routerApi, WORKER_URL: url('reconciler-worker', PORTS.reconciler) },
      secrets: { ADMIN_TOKEN: adminToken },
      healthCmd: wget(PORTS.ui, '/'),
    });

    // -------------------------------------------------------------------- load balancers
    // Internal ALB: target of the API Gateway VPC link. Only the router is reachable through it.
    this.routerAlb = new elbv2.ApplicationLoadBalancer(this, 'RouterAlb', { vpc, internetFacing: false, vpcSubnets: privateSubnets, securityGroup: sg.routerAlb, dropInvalidHeaderFields: true });
    this.routerListener = this.routerAlb.addListener('Http', { port: 80, protocol: elbv2.ApplicationProtocol.HTTP, open: false });
    this.routerListener.addTargets('Router', {
      port: PORTS.router, protocol: elbv2.ApplicationProtocol.HTTP, targets: [router], deregistrationDelay: Duration.seconds(30),
      healthCheck: { path: '/health', interval: Duration.seconds(15), healthyThresholdCount: 2, unhealthyThresholdCount: 3 },
    });

    // Control-plane ALB: VPC-internal unless explicitly published to named CIDRs (config.ts enforces HTTPS + no 0.0.0.0/0).
    const pub = cfg.controlPlane.public;
    this.uiAlb = new elbv2.ApplicationLoadBalancer(this, 'UiAlb', {
      vpc, internetFacing: pub, vpcSubnets: pub ? { subnetType: ec2.SubnetType.PUBLIC } : privateSubnets, securityGroup: sg.uiAlb, dropInvalidHeaderFields: true,
    });
    const https = !!cfg.controlPlane.certificateArn;
    const uiListener = this.uiAlb.addListener('Ui', {
      port: https ? 443 : 80,
      protocol: https ? elbv2.ApplicationProtocol.HTTPS : elbv2.ApplicationProtocol.HTTP,
      certificates: https ? [elbv2.ListenerCertificate.fromArn(cfg.controlPlane.certificateArn!)] : undefined,
      sslPolicy: https ? elbv2.SslPolicy.RECOMMENDED_TLS : undefined,
      open: false,
    });
    uiListener.addTargets('Ui', {
      port: PORTS.ui, protocol: elbv2.ApplicationProtocol.HTTP, targets: [ui], deregistrationDelay: Duration.seconds(30),
      healthCheck: { path: '/', interval: Duration.seconds(15), healthyThresholdCount: 2, unhealthyThresholdCount: 3 },
    });

    // -------------------------------------------------------------------- one-off bootstrap tasks (not services)
    const bootstrapImage = ecs.ContainerImage.fromAsset(path.join(REPO, 'infra'), { file: 'aws-cdk/bootstrap/Dockerfile', platform: AMD64 });
    const bootstrapTask = (name: string, env: Record<string, string>, secrets: Record<string, ecs.Secret>) => {
      const td = taskDef(name, 256, 512);
      td.addContainer('bootstrap', { image: bootstrapImage, command: [name], environment: env, secrets, logging: ecs.LogDrivers.awsLogs({ streamPrefix: name, logGroup: logGroup(name) }) });
      return td;
    };
    const dbz = data.debeziumSecret;
    const connectorTask = bootstrapTask('register-connector', { CONNECT_URL: url('debezium-connect', PORTS.debezium), KAFKA_REPLICATION: rf }, {
      DB_HOST: ecs.Secret.fromSecretsManager(data.legacyDbSecret, 'host'),
      DB_PORT: ecs.Secret.fromSecretsManager(data.legacyDbSecret, 'port'),
      DB_NAME: ecs.Secret.fromSecretsManager(data.legacyDbSecret, 'dbname'),
      DBZ_USER: ecs.Secret.fromSecretsManager(dbz, 'username'),
      DBZ_PASSWORD: ecs.Secret.fromSecretsManager(dbz, 'password'),
    });
    new CfnOutput(this, 'RegisterConnectorTaskDef', { value: connectorTask.family });
    if (!ext) {
      const initTask = bootstrapTask('legacy-db-init', {}, { ...dbSecrets(data.legacyDbSecret, 'DB_'), DBZ_PASSWORD: ecs.Secret.fromSecretsManager(dbz, 'password') });
      new CfnOutput(this, 'LegacyDbInitTaskDef', { value: initTask.family });
    }

    new CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new CfnOutput(this, 'PrivateSubnets', { value: vpc.selectSubnets(privateSubnets).subnetIds.join(',') });
    new CfnOutput(this, 'AppSecurityGroup', { value: sg.app.securityGroupId });
    new CfnOutput(this, 'ControlPlaneUrl', { value: `${https ? 'https' : 'http'}://${this.uiAlb.loadBalancerDnsName}`, description: pub ? 'Public (allow-listed CIDRs only)' : 'VPC-internal: reach via VPN or SSM port-forward' });
    new CfnOutput(this, 'AdminTokenSecretArn', { value: data.adminTokenSecret.secretArn });
  }
}
