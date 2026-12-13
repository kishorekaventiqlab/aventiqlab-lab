function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 8080),
  clusterArn: required("CLUSTER_ARN"),
  taskDefinitionArn: required("TASK_DEFINITION_ARN"),
  subnets: required("SUBNETS").split(","),
  securityGroup: required("SECURITY_GROUP"),
  tableName: required("TABLE_NAME"),
  apiKey: required("API_KEY"),
  signingKey: required("SIGNING_KEY"),
  workspacePort: Number(process.env.WORKSPACE_PORT ?? 8080),
  maxSessionMinutes: Number(process.env.MAX_SESSION_MINUTES ?? 120),
};
