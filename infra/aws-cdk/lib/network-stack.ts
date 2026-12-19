import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { StrataBridgeConfig } from './config';

export const PORTS = { router: 8080, legacyCore: 8081, modernLedger: 8082, debezium: 8083, acl: 8084, reconciler: 8085, ui: 3000 } as const;

export interface SecurityGroups {
  /** Shared by every ECS task. Tasks may talk to each other only on the service ports below. */
  app: ec2.SecurityGroup;
  /** Internal ALB in front of strangler-router (target of the API Gateway VPC link). */
  routerAlb: ec2.SecurityGroup;
  /** API Gateway VPC link ENIs. */
  vpcLink: ec2.SecurityGroup;
  /** ALB in front of the control-plane UI. */
  uiAlb: ec2.SecurityGroup;
  legacyDb: ec2.SecurityGroup;
  modernDb: ec2.SecurityGroup;
  redis: ec2.SecurityGroup;
  msk: ec2.SecurityGroup;
}

/**
 * VPC with three tiers: public (NAT, optional public ALB), private (ECS tasks, egress via NAT), and
 * isolated (databases, Kafka, Redis: no route to the internet). Security groups live here, with all their
 * rules, so other stacks only consume them (avoids cross-stack dependency cycles).
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly sg: SecurityGroups;

  constructor(scope: Construct, id: string, cfg: StrataBridgeConfig, props?: StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.40.0.0/16'),
      maxAzs: cfg.sizing.maxAzs,
      natGateways: cfg.sizing.natGateways,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } }, // ECR layer pulls bypass the NAT
      flowLogs: {
        all: {
          destination: ec2.FlowLogDestination.toCloudWatchLogs(new logs.LogGroup(this, 'FlowLogs', { retention: cfg.sizing.logRetention, removalPolicy: cfg.sizing.removalPolicy })),
          trafficType: ec2.FlowLogTrafficType.REJECT, // rejected traffic only: the useful signal, a fraction of the cost
        },
      },
    });

    const mk = (name: string, description: string, outbound = false) =>
      new ec2.SecurityGroup(this, name, { vpc: this.vpc, description, allowAllOutbound: outbound });

    const app = mk('AppSg', 'StrataBridge ECS tasks', true);
    const routerAlb = mk('RouterAlbSg', 'Internal ALB for strangler-router', true);
    const vpcLink = mk('VpcLinkSg', 'API Gateway VPC link', true);
    const uiAlb = mk('UiAlbSg', 'Control-plane ALB', true);
    const legacyDb = mk('LegacyDbSg', 'Legacy (simulated) PostgreSQL');
    const modernDb = mk('ModernDbSg', 'Aurora PostgreSQL (modern ledger)');
    const redis = mk('RedisSg', 'ElastiCache Redis');
    const msk = mk('MskSg', 'MSK brokers');
    this.sg = { app, routerAlb, vpcLink, uiAlb, legacyDb, modernDb, redis, msk };

    // --- tasks <-> tasks: only the service ports, only inside the app group
    for (const port of Object.values(PORTS)) app.addIngressRule(app, ec2.Port.tcp(port), `service port ${port}`);

    // --- edge
    routerAlb.addIngressRule(vpcLink, ec2.Port.tcp(80), 'API Gateway VPC link');
    app.addIngressRule(routerAlb, ec2.Port.tcp(PORTS.router), 'router ALB to router');
    app.addIngressRule(uiAlb, ec2.Port.tcp(PORTS.ui), 'UI ALB to control-plane UI');

    // --- control-plane ALB ingress: nobody but the VPC by default; explicit CIDRs if made public
    const uiPorts = cfg.controlPlane.certificateArn ? [443] : [80];
    if (cfg.controlPlane.public) {
      for (const cidr of cfg.controlPlane.allowedCidrs) for (const p of uiPorts) uiAlb.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(p), 'allowed operator range');
    } else {
      for (const p of uiPorts) uiAlb.addIngressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(p), 'VPC only (reach via VPN / SSM port-forward)');
    }

    // --- data tier: only the app group
    legacyDb.addIngressRule(app, ec2.Port.tcp(5432), 'tasks to legacy db');
    modernDb.addIngressRule(app, ec2.Port.tcp(5432), 'tasks to aurora');
    redis.addIngressRule(app, ec2.Port.tcp(6379), 'tasks to redis');
    msk.addIngressRule(app, ec2.Port.tcp(9094), 'tasks to brokers (TLS)');
    msk.addIngressRule(msk, ec2.Port.allTraffic(), 'broker to broker');
    msk.addEgressRule(msk, ec2.Port.allTraffic(), 'broker to broker');

    new CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
  }
}
