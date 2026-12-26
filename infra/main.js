const c = require("aws-cdk-lib");
const {
  aws_ec2: ec,
  aws_ecs: ecs,
  aws_ecr: ecr,
  aws_elasticloadbalancingv2: lb,
  aws_iam: iam,
  aws_secretsmanager: sm,
  aws_elasticache: cache,
  aws_dynamodb: ddb,
  aws_logs: logs,
  aws_codedeploy: deploy,
  aws_codepipeline: cp,
  aws_codepipeline_actions: actions,
  aws_codebuild: build,
  aws_cloudwatch: cw,
  aws_certificatemanager: acm,
} = c;
const app = new c.App();
const context = (k) => app.node.tryGetContext(k);
const registry = new c.Stack(app, "ManaraRegistry");
const repo = new ecr.Repository(registry, "Registry", {
  repositoryName: "manara-services",
  imageScanOnPush: true,
  imageTagMutability: ecr.TagMutability.IMMUTABLE,
  removalPolicy: c.RemovalPolicy.DESTROY,
  emptyOnDelete: true,
});
new c.CfnOutput(registry, "Repository", { value: repo.repositoryUri });
const stack = new c.Stack(app, "ManaraPlatform");
const vpc = new ec.Vpc(stack, "Network", {
  maxAzs: 2,
  natGateways: 2,
  ipAddresses: ec.IpAddresses.cidr("10.60.0.0/16"),
  subnetConfiguration: [
    "PUBLIC",
    "PRIVATE_WITH_EGRESS",
    "PRIVATE_ISOLATED",
  ].map((name) => ({ name, subnetType: ec.SubnetType[name], cidrMask: 24 })),
});
const cluster = new ecs.Cluster(stack, "Cluster", {
  vpc,
  clusterName: "manara",
  defaultCloudMapNamespace: { name: "manara.internal" },
});
const association = new ecs.CfnClusterCapacityProviderAssociations(
  stack,
  "Providers",
  {
    cluster: cluster.clusterName,
    capacityProviders: ["FARGATE"],
    defaultCapacityProviderStrategy: [
      { capacityProvider: "FARGATE", weight: 1 },
    ],
  },
);
const alb = new lb.ApplicationLoadBalancer(stack, "Edge", {
  vpc,
  internetFacing: true,
});
const listener = alb.addListener("HTTPS", {
  port: 443,
  certificates: [
    acm.Certificate.fromCertificateArn(
      stack,
      "TLS",
      context("cert") ||
        "arn:aws:acm:eu-west-3:111111111111:certificate/00000000-0000-0000-0000-000000000000",
    ),
  ],
  defaultAction: lb.ListenerAction.fixedResponse(404),
  open: false,
});
alb.connections.allowFrom(
  ec.Peer.ipv4(context("cidr") || "192.0.2.1/32"),
  ec.Port.tcp(443),
);
new c.CfnOutput(stack, "AliasTarget", { value: alb.loadBalancerDnsName });
const secret = (id) =>
  new sm.Secret(stack, id, {
    generateSecretString: { passwordLength: 40, excludePunctuation: true },
  });
const shared = secret("InternalKey"),
  password = secret("Password"),
  token = secret("RedisToken");
new c.CfnOutput(stack, "LoginSecret", { value: password.secretArn });
const sg = (id) => new ec.SecurityGroup(stack, id, { vpc });
const groups = {
  auth: sg("AuthSG"),
  orders: sg("OrdersSG"),
  notifications: sg("NotificationsSG"),
};
groups.auth.addIngressRule(groups.orders, ec.Port.tcp(8080));
groups.auth.addIngressRule(groups.notifications, ec.Port.tcp(8080));
groups.notifications.addIngressRule(groups.orders, ec.Port.tcp(8080));
const redisSG = sg("CacheSG");
redisSG.addIngressRule(groups.auth, ec.Port.tcp(6379));
const sub = new cache.CfnSubnetGroup(stack, "CacheSubnets", {
  description: "Redis",
  subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
});
const redis = new cache.CfnReplicationGroup(stack, "Sessions", {
  replicationGroupDescription: "Manara sessions",
  engine: "redis",
  engineVersion: "7.1",
  cacheNodeType: "cache.t4g.micro",
  numCacheClusters: 2,
  automaticFailoverEnabled: true,
  multiAzEnabled: true,
  atRestEncryptionEnabled: true,
  transitEncryptionEnabled: true,
  authToken: token.secretValue.unsafeUnwrap(),
  cacheSubnetGroupName: sub.ref,
  securityGroupIds: [redisSG.securityGroupId],
});
redis.addResourceDependency(token.node.defaultChild);
const source = new cp.Artifact("Source"),
  out = new cp.Artifact("Bundle");
const variables = { REPO: { value: repo.repositoryUri } };
const rollout = [];
const adot = JSON.stringify({
  receivers: { otlp: { protocols: { http: { endpoint: "127.0.0.1:4318" } } } },
  exporters: { awsxray: {} },
  service: {
    pipelines: { traces: { receivers: ["otlp"], exporters: ["awsxray"] } },
  },
});
for (const [i, name] of ["auth", "notifications", "orders"].entries()) {
  const task = new ecs.FargateTaskDefinition(stack, name + "Task", {
    family: "manara-" + name,
    cpu: 512,
    memoryLimitMiB: 1024,
  });
  variables[name.toUpperCase()] = { value: task.taskDefinitionArn };
  const environment = { SERVICE: name, OTEL: "1" },
    secrets = { INTERNAL_KEY: ecs.Secret.fromSecretsManager(shared) };
  if (name === "auth") {
    environment.REDIS_HOST = redis.attrPrimaryEndPointAddress;
    secrets.REDIS_PASSWORD = ecs.Secret.fromSecretsManager(token);
    secrets.DEMO_PASSWORD = ecs.Secret.fromSecretsManager(password);
  } else {
    const table = new ddb.Table(stack, name + "Table", {
      partitionKey: { name: "id", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: c.RemovalPolicy.DESTROY,
    });
    environment.TABLE = table.tableName;
    table.grant(task.taskRole, "dynamodb:GetItem", "dynamodb:PutItem");
  }
  task.addToTaskRolePolicy(
    new iam.PolicyStatement({
      actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
      resources: ["*"],
    }),
  );
  const logging = ecs.LogDrivers.awsLogs({
    streamPrefix: name,
    logRetention: logs.RetentionDays.ONE_WEEK,
  });
  task.addContainer("app", {
    image: ecs.ContainerImage.fromEcrRepository(repo, context("tag") || "seed"),
    environment,
    secrets,
    logging,
    portMappings: [{ containerPort: 8080 }],
    healthCheck: {
      command: [
        "CMD-SHELL",
        "node -e \"fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1))\"",
      ],
      startPeriod: c.Duration.seconds(25),
    },
  });
  task.addContainer("adot", {
    image: ecs.ContainerImage.fromRegistry(
      "public.ecr.aws/aws-observability/aws-otel-collector:latest",
    ),
    essential: false,
    command: ["--config=env:OTEL_CONFIG"],
    environment: { OTEL_CONFIG: adot },
    logging,
  });
  const service = new ecs.FargateService(stack, name + "Service", {
    cluster,
    serviceName: name,
    taskDefinition: task,
    minHealthyPercent: 100,
    desiredCount: 2,
    securityGroups: [groups[name]],
    vpcSubnets: { subnetType: ec.SubnetType.PRIVATE_WITH_EGRESS },
    capacityProviderStrategies: [{ capacityProvider: "FARGATE", weight: 1 }],
    assignPublicIp: false,
    deploymentController: { type: ecs.DeploymentControllerType.CODE_DEPLOY },
    cloudMapOptions: { name, dnsTtl: c.Duration.seconds(10) },
    healthCheckGracePeriod: c.Duration.seconds(60),
  });
  service.node.addDependency(association);
  const [blue, green] = ["Blue", "Green"].map(
    (color) =>
      new lb.ApplicationTargetGroup(stack, name + color, {
        vpc,
        targetType: lb.TargetType.IP,
        protocol: lb.ApplicationProtocol.HTTP,
        port: 8080,
        deregistrationDelay: c.Duration.seconds(30),
        healthCheck: {
          path: "/health",
          healthyThresholdCount: 2,
          interval: c.Duration.seconds(15),
        },
      }),
  );
  blue.addTarget(
    service.loadBalancerTarget({ containerName: "app", containerPort: 8080 }),
  );
  listener.addTargetGroups(name + "Route", {
    priority: 10 + i,
    conditions: [
      lb.ListenerCondition.pathPatterns([
        "/api/" + name,
        "/api/" + name + "/*",
      ]),
    ],
    targetGroups: [blue],
  });
  const alarms = [blue, green].map(
    (tg, j) =>
      new cw.Alarm(stack, name + "Errors" + j, {
        metric: new cw.Metric({
          namespace: "AWS/ApplicationELB",
          metricName: "HTTPCode_Target_5XX_Count",
          dimensionsMap: {
            LoadBalancer: alb.loadBalancerFullName,
            TargetGroup: tg.targetGroupFullName,
          },
          statistic: "Sum",
          period: c.Duration.minutes(1),
        }),
        threshold: 3,
        evaluationPeriods: 1,
        comparisonOperator:
          cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      }),
  );
  const group = new deploy.EcsDeploymentGroup(stack, name + "Deployment", {
    service,
    alarms,
    deploymentConfig: deploy.EcsDeploymentConfig.CANARY_10PERCENT_5MINUTES,
    autoRollback: {
      failedDeployment: true,
      stoppedDeployment: true,
      deploymentInAlarm: true,
    },
    blueGreenDeploymentConfig: {
      blueTargetGroup: blue,
      greenTargetGroup: green,
      listener,
      terminationWaitTime: c.Duration.minutes(5),
    },
  });
  rollout.push(
    new actions.CodeDeployEcsDeployAction({
      actionName: name,
      deploymentGroup: group,
      runOrder: i + 1,
      taskDefinitionTemplateFile: out.atPath(name + ".json"),
      appSpecTemplateFile: out.atPath("appspec.yaml"),
    }),
  );
}
const project = new build.PipelineProject(stack, "Build", {
  environment: {
    privileged: true,
    buildImage: build.LinuxBuildImage.STANDARD_7_0,
  },
  environmentVariables: variables,
  buildSpec: build.BuildSpec.fromSourceFilename("buildspec.yml"),
});
repo.grantPullPush(project);
project.addToRolePolicy(
  new iam.PolicyStatement({
    actions: ["ecs:DescribeTaskDefinition"],
    resources: ["*"],
  }),
);
new cp.Pipeline(stack, "Pipeline", {
  pipelineName: "manara",
  pipelineType: cp.PipelineType.V2,
  executionMode: cp.ExecutionMode.QUEUED,
  stages: [
    {
      stageName: "Source",
      actions: [
        new actions.CodeStarConnectionsSourceAction({
          actionName: "GitHub",
          owner: context("owner") || "example",
          repo: context("repo") || "manara-ecs",
          branch: "main",
          connectionArn:
            context("connection") ||
            "arn:aws:codeconnections:eu-west-3:111111111111:connection/00000000-0000-0000-0000-000000000000",
          output: source,
        }),
      ],
    },
    {
      stageName: "Build",
      actions: [
        new actions.CodeBuildAction({
          actionName: "Package",
          project,
          input: source,
          outputs: [out],
        }),
      ],
    },
    { stageName: "Deploy", actions: rollout },
  ],
});
app.synth();
