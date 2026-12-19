import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { StrataBridgeApp, buildApp } from '../lib/app';

/** Builds the real app (same wiring as bin/) with the given CDK context. Asset staging is off: no Docker, no copies. */
const ENV = { account: '111111111111', region: 'us-east-1' };
const AZS = { [`availability-zones:account=${ENV.account}:region=${ENV.region}`]: ['us-east-1a', 'us-east-1b', 'us-east-1c'] };

const build = (context: Record<string, string> = {}, env: typeof ENV | null = ENV): { app: StrataBridgeApp; t: Record<'network' | 'data' | 'platform' | 'edge', Template> } => {
  const app = new App({ context: { 'aws:cdk:disable-asset-staging': true, 'aws:cdk:bundling-stacks': [], ...AZS, ...context } });
  const sb = buildApp(app, env ?? undefined);
  return { app: sb, t: { network: Template.fromStack(sb.network), data: Template.fromStack(sb.data), platform: Template.fromStack(sb.platform), edge: Template.fromStack(sb.edge) } };
};

const containers = (t: Template): { name: string; env: string[]; secrets: string[]; family: string }[] =>
  Object.values(t.findResources('AWS::ECS::TaskDefinition')).flatMap((td: any) =>
    td.Properties.ContainerDefinitions.map((c: any) => ({
      name: c.Name as string,
      env: (c.Environment ?? []).map((e: any) => e.Name as string),
      secrets: (c.Secrets ?? []).map((e: any) => e.Name as string),
      family: td.Properties.Family as string,
    })),
  );

describe('dev (defaults)', () => {
  const { t } = build();

  test('databases are private, encrypted, and the legacy one streams logically', () => {
    t.data.hasResourceProperties('AWS::RDS::DBInstance', { PubliclyAccessible: false, StorageEncrypted: true, Engine: 'postgres' });
    t.data.hasResourceProperties('AWS::RDS::DBParameterGroup', { Parameters: Match.objectLike({ 'rds.logical_replication': '1' }) });
    t.data.hasResourceProperties('AWS::RDS::DBCluster', {
      Engine: 'aurora-postgresql',
      StorageEncrypted: true,
      ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 4 },
    });
  });

  test('redis and kafka are encrypted in transit and at rest', () => {
    t.data.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', { TransitEncryptionEnabled: true, AtRestEncryptionEnabled: true });
    t.data.hasResourceProperties('AWS::MSK::Cluster', { EncryptionInfo: { EncryptionInTransit: { ClientBroker: 'TLS', InCluster: true } } });
  });

  test('kafka is configured for the topics the platform relies on', () => {
    const cfg = Object.values(t.data.findResources('AWS::MSK::Configuration'))[0] as any;
    expect(cfg.Properties.ServerProperties).toContain('auto.create.topics.enable=true');
    expect(cfg.Properties.ServerProperties).toContain('min.insync.replicas=1');
    t.data.hasResourceProperties('AWS::MSK::Cluster', { NumberOfBrokerNodes: 2 });
  });

  test('data tier accepts connections only from the app security group', () => {
    const rules = Object.values(t.network.findResources('AWS::EC2::SecurityGroupIngress')) as any[];
    const toData = rules.filter((r) => /(LegacyDbSg|ModernDbSg|RedisSg)/.test(JSON.stringify(r.Properties.GroupId)));
    expect(toData).toHaveLength(3);
    for (const r of toData) {
      expect(r.Properties.CidrIp).toBeUndefined();
      expect(JSON.stringify(r.Properties.SourceSecurityGroupId)).toContain('AppSg');
    }
    const toMsk = rules.filter((r) => JSON.stringify(r.Properties.GroupId).includes('MskSg') && r.Properties.IpProtocol === 'tcp');
    expect(toMsk.map((r) => r.Properties.FromPort)).toEqual([9094]);
  });

  test('every task is x86_64, private, and rolls back bad deploys', () => {
    for (const td of Object.values(t.platform.findResources('AWS::ECS::TaskDefinition')) as any[]) {
      expect(td.Properties.RuntimePlatform.CpuArchitecture).toBe('X86_64');
    }
    const services = Object.values(t.platform.findResources('AWS::ECS::Service')) as any[];
    expect(services.length).toBe(7); // legacy-core, modern-ledger, debezium, acl, router, reconciler, ui
    for (const s of services) {
      expect(s.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe('DISABLED');
      expect(s.Properties.DeploymentConfiguration.DeploymentCircuitBreaker).toEqual({ Enable: true, Rollback: true });
    }
  });

  test('no credential ever appears as a plain environment variable', () => {
    for (const c of containers(t.platform)) {
      expect(c.env.filter((n) => /PASSWORD|TOKEN|SECRET|CREDENTIAL/i.test(n))).toEqual([]);
    }
    const byName = Object.fromEntries(containers(t.platform).map((c) => [c.name, c]));
    expect(byName['strangler-router']!.secrets).toContain('ADMIN_TOKEN');
    expect(byName['control-plane-ui']!.secrets).toContain('ADMIN_TOKEN');
    expect(byName['legacy-core']!.secrets).toEqual(expect.arrayContaining(['DB_HOST', 'DB_PASSWORD']));
    expect(byName['modern-ledger']!.secrets).toContain('SPRING_DATASOURCE_PASSWORD');
  });

  test('services are wired for TLS to redis, kafka and the databases', () => {
    const envOf = (name: string) => {
      const td = Object.values(t.platform.findResources('AWS::ECS::TaskDefinition')).flatMap((x: any) => x.Properties.ContainerDefinitions).find((c: any) => c.Name === name) as any;
      return Object.fromEntries((td.Environment ?? []).map((e: any) => [e.Name, e.Value]));
    };
    expect(JSON.stringify(envOf('strangler-router').REDIS_URL)).toContain('rediss://');
    expect(envOf('acl-service').SPRING_DATA_REDIS_SSL_ENABLED).toBe('true');
    expect(envOf('acl-service').SPRING_KAFKA_SECURITY_PROTOCOL).toBe('SSL');
    expect(envOf('modern-ledger').DB_PARAMS).toBe('?sslmode=require');
    expect(envOf('legacy-core').DB_SSL).toBe('true');
    expect(envOf('reconciler-worker').KAFKA_SSL).toBe('true');
    expect(envOf('debezium-connect').CONNECT_PRODUCER_SECURITY_PROTOCOL).toBe('SSL');
  });

  test('both load balancers are internal; the control plane is not on the internet by default', () => {
    const lbs = Object.values(t.platform.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer')) as any[];
    expect(lbs).toHaveLength(2);
    for (const lb of lbs) expect(lb.Properties.Scheme).toBe('internal');
  });

  test('edge API publishes exactly the two client routes, IAM-authorised, and never /admin', () => {
    const routes = Object.values(t.edge.findResources('AWS::ApiGatewayV2::Route')) as any[];
    expect(routes.map((r) => r.Properties.RouteKey).sort()).toEqual(['GET /api/v1/accounts/{id}', 'POST /api/v1/transfers']);
    for (const r of routes) expect(r.Properties.AuthorizationType).toBe('AWS_IAM');
    expect(JSON.stringify(t.edge.toJSON())).not.toContain('/admin');
    t.edge.hasResourceProperties('AWS::ApiGatewayV2::Stage', { DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 }, AccessLogSettings: Match.objectLike({ DestinationArn: Match.anyValue() }) });
  });

  test('bootstrap tasks exist for db init and connector registration', () => {
    const names = containers(t.platform).filter((c) => c.family.match(/bootstrap|init|connector/i) || ['bootstrap'].includes(c.name)).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['bootstrap']));
    expect(Object.keys(t.platform.toJSON().Outputs)).toEqual(expect.arrayContaining(['LegacyDbInitTaskDef', 'RegisterConnectorTaskDef', 'ClusterName', 'PrivateSubnets', 'AppSecurityGroup']));
  });

  test('alarms exist for the edge', () => {
    t.edge.resourceCountIs('AWS::CloudWatch::Alarm', 3);
  });
});

describe('prod', () => {
  const { t } = build({ stage: 'prod' });

  test('is highly available and protected from deletion', () => {
    t.data.hasResourceProperties('AWS::MSK::Cluster', { NumberOfBrokerNodes: 3 });
    t.data.hasResourceProperties('AWS::RDS::DBInstance', { MultiAZ: true, DeletionProtection: true });
    t.data.hasResourceProperties('AWS::RDS::DBCluster', { DeletionProtection: true });
    t.data.resourceCountIs('AWS::RDS::DBInstance', 3); // legacy + aurora writer + reader (instances of the cluster are DBInstance too)
    t.data.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', { NumCacheClusters: 2, AutomaticFailoverEnabled: true, MultiAZEnabled: true });
    t.data.hasResourceProperties('AWS::RDS::DBParameterGroup', { Parameters: Match.objectLike({ 'rds.logical_replication': '1' }) });
    t.network.resourceCountIs('AWS::EC2::NatGateway', 3);
    const cfg = Object.values(t.data.findResources('AWS::MSK::Configuration'))[0] as any;
    expect(cfg.Properties.ServerProperties).toContain('default.replication.factor=3');
    expect(cfg.Properties.ServerProperties).toContain('min.insync.replicas=2');
  });

  test('stateful resources are retained or snapshotted', () => {
    const deletion = (type: string) => Object.values(t.data.findResources(type)).map((r: any) => r.DeletionPolicy);
    // Aurora's data lives in the cluster volume, so its instances are disposable; the cluster itself snapshots on delete.
    const legacy = Object.values(t.data.findResources('AWS::RDS::DBInstance')).filter((r: any) => r.Properties.Engine === 'postgres') as any[];
    expect(legacy.map((r) => r.DeletionPolicy)).toEqual(['Retain']);
    expect(deletion('AWS::RDS::DBCluster')).toEqual(['Snapshot']);
  });

  test('critical services run redundantly and autoscale; singletons stay singletons', () => {
    const desired = (n: string) => (Object.values(t.platform.findResources('AWS::ECS::Service')) as any[]).find((s) => s.Properties.ServiceName === n).Properties.DesiredCount;
    expect(desired('modern-ledger')).toBe(2);
    expect(desired('strangler-router')).toBe(2);
    expect(desired('acl-service')).toBe(3);
    expect(desired('reconciler-worker')).toBe(1);
    expect(desired('debezium-connect')).toBe(1);
    t.platform.resourceCountIs('AWS::ApplicationAutoScaling::ScalableTarget', 2);
  });
});

describe('guardrails (fail at synth, not at deploy)', () => {
  const fails = (context: Record<string, string>, msg: RegExp) => expect(() => build(context)).toThrow(msg);

  test('open edge is refused in prod', () => fails({ stage: 'prod', edgeAuth: 'none' }, /edgeAuth=none is not allowed with stage=prod/));
  test('jwt needs issuer and audience', () => fails({ edgeAuth: 'jwt' }, /requires context 'jwtIssuer'/));
  test('public control plane needs CIDRs', () => fails({ publicControlPlane: 'true' }, /requires context 'controlPlaneCidrs'/));
  test('public control plane must not be open to the world', () => fails({ publicControlPlane: 'true', controlPlaneCidrs: '0.0.0.0/0', controlPlaneCertificateArn: 'arn:aws:acm:us-east-1:111111111111:certificate/x' }, /must not be open to the world/));
  test('public control plane needs HTTPS', () => fails({ publicControlPlane: 'true', controlPlaneCidrs: '203.0.113.0/24' }, /requires context 'controlPlaneCertificateArn'/));
  test('external legacy needs both secret and api url', () => fails({ externalLegacyDbSecretArn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:x-abcdef' }, /must be provided together/));
  test('unknown stage', () => fails({ stage: 'staging' }, /must be dev or prod/));
});

describe('environment-agnostic synth', () => {
  test('dev still works (2 AZs, 2 brokers)', () => expect(() => build({}, null)).not.toThrow());
  test('prod is refused with an actionable message instead of building an invalid MSK cluster', () =>
    expect(() => build({ stage: 'prod' }, null)).toThrow(/multiple of the AZ count/));
});

describe('optional modes', () => {
  test('public control plane: internet-facing ALB, HTTPS only, allow-listed CIDR only', () => {
    const { t } = build({ publicControlPlane: 'true', controlPlaneCidrs: '203.0.113.0/24', controlPlaneCertificateArn: 'arn:aws:acm:us-east-1:111111111111:certificate/abc' });
    const schemes = (Object.values(t.platform.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer')) as any[]).map((l) => l.Properties.Scheme).sort();
    expect(schemes).toEqual(['internal', 'internet-facing']);
    t.platform.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 443, Protocol: 'HTTPS' });
    const uiSg = Object.entries(t.network.findResources('AWS::EC2::SecurityGroup')).find(([id]) => id.startsWith('UiAlbSg'))![1] as any;
    const cidrRules = (uiSg.Properties.SecurityGroupIngress as any[]).map((r) => [r.CidrIp, r.FromPort]);
    expect(cidrRules).toEqual([['203.0.113.0/24', 443]]);
  });

  test('jwt edge auth', () => {
    const { t } = build({ edgeAuth: 'jwt', jwtIssuer: 'https://issuer.example.com/', jwtAudience: 'stratabridge' });
    for (const r of Object.values(t.edge.findResources('AWS::ApiGatewayV2::Route')) as any[]) expect(r.Properties.AuthorizationType).toBe('JWT');
    t.edge.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', { AuthorizerType: 'JWT', JwtConfiguration: { Audience: ['stratabridge'], Issuer: 'https://issuer.example.com/' } });
  });

  test('external legacy: nothing simulated is deployed, and the real endpoint is used', () => {
    const { t } = build({ externalLegacyDbSecretArn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:mainframe-abcdef', externalLegacyApiUrl: 'https://core.bank.internal:8443' });
    t.data.resourceCountIs('AWS::RDS::DBParameterGroup', 0);
    t.data.resourceCountIs('AWS::RDS::DBInstance', 1); // aurora writer only
    const names = (Object.values(t.platform.findResources('AWS::ECS::Service')) as any[]).map((s) => s.Properties.ServiceName);
    expect(names).not.toContain('legacy-core');
    expect(names).toHaveLength(6);
    expect(JSON.stringify(t.platform.toJSON())).toContain('https://core.bank.internal:8443');
    expect(Object.keys(t.platform.toJSON().Outputs)).not.toContain('LegacyDbInitTaskDef');
  });
});
