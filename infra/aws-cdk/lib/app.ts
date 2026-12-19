import { App, Tags } from 'aws-cdk-lib';
import { StrataBridgeConfig, loadConfig } from './config';
import { DataStack } from './data-stack';
import { EdgeStack } from './edge-stack';
import { NetworkStack } from './network-stack';
import { PlatformStack } from './platform-stack';

export interface StrataBridgeApp {
  cfg: StrataBridgeConfig;
  network: NetworkStack;
  data: DataStack;
  platform: PlatformStack;
  edge: EdgeStack;
}

/** The whole deployment. Shared by bin/ (real deploys) and test/ (so tests exercise exactly what ships). */
export function buildApp(app: App, env?: { account: string; region?: string }): StrataBridgeApp {
  const cfg = loadConfig(app);
  const name = (s: string) => `${cfg.prefix}-${cfg.stage}-${s}`;

  const network = new NetworkStack(app, name('Network'), cfg, { env });
  const data = new DataStack(app, name('Data'), cfg, { env, vpc: network.vpc, sg: network.sg });
  const platform = new PlatformStack(app, name('Platform'), cfg, { env, vpc: network.vpc, sg: network.sg, data });
  const edge = new EdgeStack(app, name('Edge'), cfg, { env, vpc: network.vpc, sg: network.sg, routerListener: platform.routerListener, routerAlb: platform.routerAlb });

  Tags.of(app).add('project', 'stratabridge');
  Tags.of(app).add('stage', cfg.stage);
  return { cfg, network, data, platform, edge };
}
