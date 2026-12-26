const assert = require("node:assert/strict");
const resources = Object.values(
  require("../cdk.out/ManaraPlatform.template.json").Resources,
);
const of = (t) =>
  resources.filter((r) => r.Type === "AWS::" + t).map((r) => r.Properties);
for (const [t, n] of Object.entries({
  "EC2::Subnet": 6,
  "EC2::NatGateway": 2,
  "ECS::Service": 3,
  "ECS::TaskDefinition": 3,
  "ServiceDiscovery::Service": 3,
  "ElasticLoadBalancingV2::TargetGroup": 6,
  "ElasticLoadBalancingV2::ListenerRule": 3,
  "SecretsManager::Secret": 3,
  "ElastiCache::ReplicationGroup": 1,
  "DynamoDB::Table": 2,
  "CodeDeploy::DeploymentGroup": 3,
  "CloudWatch::Alarm": 6,
  "CodePipeline::Pipeline": 1,
})) {
  assert.equal(of(t).length, n, t);
  console.log("PASS", t, n);
}
for (const s of of("ECS::Service")) {
  assert.equal(
    s.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp,
    "DISABLED",
  );
  assert.equal(s.DeploymentController.Type, "CODE_DEPLOY");
  assert.equal(s.ServiceRegistries.length, 1);
  assert.equal(s.DesiredCount, 2);
  assert.equal(s.CapacityProviderStrategy[0].CapacityProvider, "FARGATE");
}
for (const g of of("CodeDeploy::DeploymentGroup"))
  assert(
    g.AutoRollbackConfiguration.Events.includes("DEPLOYMENT_STOP_ON_ALARM"),
  );
const cache = of("ElastiCache::ReplicationGroup")[0];
assert(
  cache.TransitEncryptionEnabled &&
    cache.AtRestEncryptionEnabled &&
    cache.MultiAZEnabled,
);
const registry = Object.values(
  require("../cdk.out/ManaraRegistry.template.json").Resources,
).find((r) => r.Type === "AWS::ECR::Repository");
assert(registry.Properties.ImageScanningConfiguration.ScanOnPush);
console.log(
  "PASS private tasks, deployment controller, DNS, rollback, cache, ECR",
);
