#!/usr/bin/env bash
# Runs the one-off bootstrap ECS tasks of a deployed StrataBridge stack (see infra/aws-cdk/README.md).
#   scripts/aws-bootstrap.sh [stage] [prefix]      e.g. scripts/aws-bootstrap.sh dev
# Order matters: legacy-db-init (only when the legacy DB is simulated) -> register-connector.
# Uses whatever AWS credentials/region your shell already has. Creates no infrastructure; it only starts two short tasks.
set -euo pipefail
STAGE="${1:-dev}"; PREFIX="${2:-StrataBridge}"
PLATFORM="${PREFIX}-${STAGE}-Platform"

out() { aws cloudformation describe-stacks --stack-name "$PLATFORM" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text; }
CLUSTER=$(out ClusterName); SUBNETS=$(out PrivateSubnets); SG=$(out AppSecurityGroup)
INIT=$(out LegacyDbInitTaskDef || true); CONNECTOR=$(out RegisterConnectorTaskDef)

run_task() {
  local family="$1" arn
  echo ">> running $family"
  arn=$(aws ecs run-task --cluster "$CLUSTER" --launch-type FARGATE --task-definition "$family" \
    --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SG],assignPublicIp=DISABLED}" \
    --query 'tasks[0].taskArn' --output text)
  [ "$arn" != "None" ] || { echo "task failed to start" >&2; exit 1; }
  aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$arn"
  local code; code=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$arn" --query 'tasks[0].containers[0].exitCode' --output text)
  [ "$code" = "0" ] || { echo "$family exited with code $code (see its CloudWatch log group)" >&2; exit 1; }
  echo "   ok"
}

if [ -n "$INIT" ] && [ "$INIT" != "None" ]; then run_task "$INIT"; else echo ">> external legacy DB: skipping legacy-db-init"; fi
run_task "$CONNECTOR"
echo "Done. Check the control plane's pipeline panel: Debezium should report RUNNING."
