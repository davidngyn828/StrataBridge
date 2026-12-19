import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cw_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { StrataBridgeConfig } from './config';
import { SecurityGroups } from './network-stack';

export interface EdgeStackProps extends StackProps {
  vpc: ec2.IVpc;
  sg: SecurityGroups;
  routerListener: elbv2.IApplicationListener;
  routerAlb: elbv2.ApplicationLoadBalancer;
}

/**
 * Client-facing edge: API Gateway (HTTP API) -> VPC link -> internal ALB -> strangler-router.
 * Only the two edge routes are published. /admin/* is never routed, so cutover control is unreachable from outside the VPC.
 */
export class EdgeStack extends Stack {
  readonly api: apigwv2.HttpApi;

  constructor(scope: Construct, id: string, cfg: StrataBridgeConfig, props: EdgeStackProps) {
    super(scope, id, props);

    this.api = new apigwv2.HttpApi(this, 'EdgeApi', {
      apiName: `${cfg.prefix}-${cfg.stage}-edge`,
      description: 'StrataBridge client API (accounts, transfers) in front of the strangler router',
    });

    const vpcLink = new apigwv2.VpcLink(this, 'VpcLink', {
      vpc: props.vpc,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [props.sg.vpcLink],
    });
    const integration = new integrations.HttpAlbIntegration('Router', props.routerListener, { vpcLink });

    const authorizer: apigwv2.IHttpRouteAuthorizer | undefined =
      cfg.edge.auth === 'iam' ? new authorizers.HttpIamAuthorizer()
      : cfg.edge.auth === 'jwt' ? new authorizers.HttpJwtAuthorizer('Jwt', cfg.edge.jwtIssuer!, { jwtAudience: cfg.edge.jwtAudience! })
      : undefined;

    this.api.addRoutes({ path: '/api/v1/accounts/{id}', methods: [apigwv2.HttpMethod.GET], integration, authorizer });
    this.api.addRoutes({ path: '/api/v1/transfers', methods: [apigwv2.HttpMethod.POST], integration, authorizer });

    // Throttling + access logs on the default stage (L2 does not expose either).
    const accessLogs = new logs.LogGroup(this, 'AccessLogs', { retention: cfg.sizing.logRetention, removalPolicy: cfg.sizing.removalPolicy });
    const stage = this.api.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: cfg.edge.throttleRps, throttlingBurstLimit: cfg.edge.throttleBurst, detailedMetricsEnabled: true };
    stage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({ requestId: '$context.requestId', ip: '$context.identity.sourceIp', method: '$context.httpMethod', path: '$context.path', status: '$context.status', latencyMs: '$context.responseLatency', integrationStatus: '$context.integrationStatus', error: '$context.error.message', principal: '$context.identity.userArn' }),
    };

    // ------------------------------------------------------------------ alarms
    const topic = new sns.Topic(this, 'Alarms', { displayName: `${cfg.prefix} ${cfg.stage} alarms` });
    if (cfg.alarmEmail) topic.addSubscription(new subs.EmailSubscription(cfg.alarmEmail));
    const act = new cw_actions.SnsAction(topic);
    const apiMetric = (name: string, stat: string) =>
      new cloudwatch.Metric({ namespace: 'AWS/ApiGateway', metricName: name, dimensionsMap: { ApiId: this.api.apiId }, statistic: stat, period: Duration.minutes(5) });

    const a1 = new cloudwatch.Alarm(this, 'Api5xx', { metric: apiMetric('5xx', 'Sum'), threshold: 5, evaluationPeriods: 1, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, alarmDescription: 'Edge API returning 5xx: check strangler-router and the circuit-breaker state in the control plane' });
    const a2 = new cloudwatch.Alarm(this, 'ApiLatencyP99', { metric: apiMetric('Latency', 'p99'), threshold: 3000, evaluationPeriods: 3, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, alarmDescription: 'Edge API p99 above 3s' });
    const a3 = new cloudwatch.Alarm(this, 'RouterUnhealthyHosts', {
      metric: new cloudwatch.Metric({ namespace: 'AWS/ApplicationELB', metricName: 'UnHealthyHostCount', dimensionsMap: { LoadBalancer: props.routerAlb.loadBalancerFullName }, statistic: 'Maximum', period: Duration.minutes(1) }),
      threshold: 1, evaluationPeriods: 3, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, alarmDescription: 'strangler-router has unhealthy targets',
    });
    for (const a of [a1, a2, a3]) a.addAlarmAction(act);

    new CfnOutput(this, 'EdgeApiUrl', { value: this.api.apiEndpoint, description: `Client API (auth: ${cfg.edge.auth})` });
    new CfnOutput(this, 'AlarmTopicArn', { value: topic.topicArn });
  }
}
