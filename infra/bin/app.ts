import { App, Tags } from "aws-cdk-lib";
import { WorkspaceStack } from "../lib/workspace-stack.js";

const app = new App();
const stack = new WorkspaceStack(app, "AventiqWorkspacePoc", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "ap-south-1",
  },
  description: "AventiqLab PoC: browser VS Code (code-server) per learner on ECS Fargate behind CloudFront",
});
Tags.of(stack).add("project", "aventiq-workspace-poc");
