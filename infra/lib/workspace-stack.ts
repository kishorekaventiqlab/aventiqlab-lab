import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecrAssets from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

const WORKSPACE_PORT = 8080;
const ROUTER_PORT = 8080;
const IDLE_MINUTES = 15;
const MAX_SESSION_MINUTES = 120;
export const CHALLENGE_TAG = "challenge-sample";

export class WorkspaceStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // ---- Network -----------------------------------------------------------
    // Workspaces and the router live in private subnets with no public IP.
    // One NAT gateway for outbound traffic (PoC: egress is open; the allowlist
    // comes later). The public subnets only host the NAT gateway, and the
    // internet gateway is also required by CloudFront VPC origins.
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "private", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 20 },
      ],
    });
    const privateSubnets = vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS });

    // ---- Images and data ---------------------------------------------------
    const repo = new ecr.Repository(this, "WorkspaceRepo", {
      repositoryName: "aventiq-workspaces",
      imageScanOnPush: true,
      removalPolicy: RemovalPolicy.DESTROY,
      emptyOnDelete: true,
      lifecycleRules: [{ maxImageCount: 20 }],
    });

    const table = new dynamodb.TableV2(this, "Sessions", {
      partitionKey: { name: "id", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: "ttl",
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const apiKey = new secretsmanager.Secret(this, "ApiKey", {
      description: "PoC launcher API key (x-api-key)",
      generateSecretString: { excludePunctuation: true, passwordLength: 32 },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const signingKey = new secretsmanager.Secret(this, "SigningKey", {
      description: "HMAC key for workspace launch tokens and cookies",
      generateSecretString: { excludePunctuation: true, passwordLength: 64 },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const cluster = new ecs.Cluster(this, "Cluster", { vpc });

    // ---- Workspace task (one per learner session) ---------------------------
    const workspaceSg = new ec2.SecurityGroup(this, "WorkspaceSg", {
      vpc,
      description: "code-server workspace tasks: inbound from router only",
      allowAllOutbound: true, // PoC; replace with an egress allowlist
    });

    const workspaceLogs = new logs.LogGroup(this, "WorkspaceLogs", {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const workspaceTask = new ecs.FargateTaskDefinition(this, "WorkspaceTask", {
      family: "aventiq-workspace-sample",
      cpu: 1024,
      memoryLimitMiB: 2048,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    workspaceTask.addContainer("workspace", {
      containerName: "workspace",
      image: ecs.ContainerImage.fromEcrRepository(repo, CHALLENGE_TAG),
      essential: true,
      portMappings: [{ containerPort: WORKSPACE_PORT }],
      logging: ecs.LogDrivers.awsLogs({ logGroup: workspaceLogs, streamPrefix: "ws" }),
      stopTimeout: Duration.seconds(30),
    });
    // Learner code runs here: give the task NO IAM role at all, so there are
    // no AWS credentials to steal from the metadata endpoint.
    workspaceTask.node.tryRemoveChild("TaskRole");
    (workspaceTask.node.defaultChild as ecs.CfnTaskDefinition).addPropertyDeletionOverride("TaskRoleArn");

    // ---- Router (session API + authenticating proxy) ------------------------
    const albSg = new ec2.SecurityGroup(this, "AlbSg", {
      vpc,
      description: "Internal ALB: inbound from CloudFront only",
      allowAllOutbound: false,
    });
    const cloudfrontPrefixList = ec2.PrefixList.fromLookup(this, "CloudFrontOriginFacing", {
      prefixListName: "com.amazonaws.global.cloudfront.origin-facing",
    });
    albSg.addIngressRule(ec2.Peer.prefixList(cloudfrontPrefixList.prefixListId), ec2.Port.tcp(80), "CloudFront");

    const routerSg = new ec2.SecurityGroup(this, "RouterSg", {
      vpc,
      description: "Session router tasks",
      allowAllOutbound: true, // AWS APIs via NAT, and workspace tasks
    });
    routerSg.addIngressRule(albSg, ec2.Port.tcp(ROUTER_PORT), "ALB");
    albSg.addEgressRule(routerSg, ec2.Port.tcp(ROUTER_PORT), "to router");
    workspaceSg.addIngressRule(routerSg, ec2.Port.tcp(WORKSPACE_PORT), "router only");

    const routerTask = new ecs.FargateTaskDefinition(this, "RouterTask", {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    routerTask.addContainer("router", {
      containerName: "router",
      image: ecs.ContainerImage.fromAsset(path.join(repoRoot, "router"), {
        platform: ecrAssets.Platform.LINUX_ARM64,
      }),
      portMappings: [{ containerPort: ROUTER_PORT }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: "router",
        logRetention: logs.RetentionDays.ONE_WEEK,
      }),
      environment: {
        PORT: String(ROUTER_PORT),
        CLUSTER_ARN: cluster.clusterArn,
        TASK_DEFINITION_ARN: workspaceTask.taskDefinitionArn,
        SUBNETS: privateSubnets.subnetIds.join(","),
        SECURITY_GROUP: workspaceSg.securityGroupId,
        TABLE_NAME: table.tableName,
        WORKSPACE_PORT: String(WORKSPACE_PORT),
        MAX_SESSION_MINUTES: String(MAX_SESSION_MINUTES),
      },
      secrets: {
        API_KEY: ecs.Secret.fromSecretsManager(apiKey),
        SIGNING_KEY: ecs.Secret.fromSecretsManager(signingKey),
      },
    });

    // Router permissions: start/stop/describe workspace tasks in this cluster.
    table.grantReadWriteData(routerTask.taskRole);
    const workspaceFamilyArn = this.formatArn({
      service: "ecs",
      resource: "task-definition",
      resourceName: `${workspaceTask.family}:*`,
    });
    const inCluster = { ArnEquals: { "ecs:cluster": cluster.clusterArn } };
    routerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["ecs:RunTask"], resources: [workspaceFamilyArn], conditions: inCluster }),
    );
    routerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["ecs:StopTask", "ecs:DescribeTasks"],
        resources: ["*"],
        conditions: inCluster,
      }),
    );
    routerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["ecs:TagResource"], resources: ["*"] }),
    );
    workspaceTask.obtainExecutionRole().grantPassRole(routerTask.taskRole);

    const routerService = new ecs.FargateService(this, "RouterService", {
      cluster,
      taskDefinition: routerTask,
      desiredCount: 1,
      securityGroups: [routerSg],
      vpcSubnets: privateSubnets,
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: false,
      securityGroup: albSg,
      vpcSubnets: privateSubnets,
      idleTimeout: Duration.seconds(3600), // long-lived editor WebSockets
    });
    alb.addListener("Http", { port: 80, open: false }).addTargets("Router", {
      port: ROUTER_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [routerService],
      healthCheck: { path: "/healthz", healthyHttpCodes: "200", interval: Duration.seconds(15) },
      deregistrationDelay: Duration.seconds(30),
    });

    // ---- CloudFront --------------------------------------------------------
    const distribution = new cloudfront.Distribution(this, "Cdn", {
      comment: "AventiqLab workspace PoC",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200, // includes India
      defaultBehavior: {
        origin: origins.VpcOrigin.withApplicationLoadBalancer(alb, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          httpPort: 80,
          readTimeout: Duration.seconds(60),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // Forwards all headers (incl. Sec-WebSocket-*), cookies and query strings.
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
    });

    // ---- Reaper: stop idle / expired / dead sessions every minute -----------
    const reaper = new nodejs.NodejsFunction(this, "Reaper", {
      entry: path.join(here, "..", "lambda", "reaper.ts"),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: Duration.seconds(50),
      memorySize: 256,
      logGroup: new logs.LogGroup(this, "ReaperLogs", {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: {
        TABLE_NAME: table.tableName,
        CLUSTER_ARN: cluster.clusterArn,
        IDLE_MINUTES: String(IDLE_MINUTES),
        MAX_SESSION_MINUTES: String(MAX_SESSION_MINUTES),
      },
    });
    table.grantReadWriteData(reaper);
    reaper.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:StopTask", "ecs:DescribeTasks"],
        resources: ["*"],
        conditions: inCluster,
      }),
    );
    new events.Rule(this, "ReaperSchedule", {
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(reaper)],
    });

    // ---- Outputs -----------------------------------------------------------
    new CfnOutput(this, "Url", { value: `https://${distribution.distributionDomainName}/` });
    new CfnOutput(this, "RepositoryUri", { value: repo.repositoryUri });
    new CfnOutput(this, "ChallengeTag", { value: CHALLENGE_TAG });
    new CfnOutput(this, "ApiKeySecretArn", { value: apiKey.secretArn });
    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "SessionsTable", { value: table.tableName });
  }
}
