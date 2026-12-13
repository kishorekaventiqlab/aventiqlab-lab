// Session store (DynamoDB) and workspace task control (ECS).
import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DescribeTasksCommand, ECSClient, RunTaskCommand, StopTaskCommand } from "@aws-sdk/client-ecs";
import { config } from "./config.js";

export type Status = "STARTING" | "RUNNING" | "STOPPED" | "FAILED";

export interface Session {
  id: string;
  status: Status;
  taskArn: string;
  ip?: string;
  createdAt: number; // unix seconds
  lastActivity: number; // unix seconds
  ttl: number; // DynamoDB TTL, unix seconds
  reason?: string;
}

const ecs = new ECSClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const now = () => Math.floor(Date.now() / 1000);

export async function createSession(): Promise<Session> {
  const id = randomUUID();
  const out = await ecs.send(
    new RunTaskCommand({
      cluster: config.clusterArn,
      taskDefinition: config.taskDefinitionArn,
      launchType: "FARGATE",
      count: 1,
      startedBy: id, // max 36 chars, a UUID fits
      propagateTags: "TASK_DEFINITION",
      tags: [{ key: "aventiq:session", value: id }],
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: config.subnets,
          securityGroups: [config.securityGroup],
          assignPublicIp: "DISABLED",
        },
      },
    }),
  );
  const taskArn = out.tasks?.[0]?.taskArn;
  if (!taskArn) {
    throw new Error(`RunTask failed: ${JSON.stringify(out.failures ?? [])}`);
  }
  const t = now();
  const s: Session = { id, status: "STARTING", taskArn, createdAt: t, lastActivity: t, ttl: t + 86400 };
  await ddb.send(new PutCommand({ TableName: config.tableName, Item: s }));
  return s;
}

export async function getSession(id: string): Promise<Session | undefined> {
  const out = await ddb.send(new GetCommand({ TableName: config.tableName, Key: { id } }));
  return out.Item as Session | undefined;
}

async function setStatus(id: string, status: Status, extra: { ip?: string; reason?: string } = {}) {
  const names: Record<string, string> = { "#s": "status" };
  const values: Record<string, unknown> = { ":s": status };
  let expr = "SET #s = :s";
  if (extra.ip) {
    expr += ", ip = :ip";
    values[":ip"] = extra.ip;
  }
  if (extra.reason) {
    expr += ", reason = :r";
    values[":r"] = extra.reason;
  }
  await ddb.send(
    new UpdateCommand({
      TableName: config.tableName,
      Key: { id },
      UpdateExpression: expr,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}

/** Advance a STARTING session: find the task IP and wait for code-server's health check. */
export async function refresh(s: Session): Promise<Session> {
  if (s.status !== "STARTING") return s;
  const out = await ecs.send(new DescribeTasksCommand({ cluster: config.clusterArn, tasks: [s.taskArn] }));
  const task = out.tasks?.[0];
  if (!task || task.lastStatus === "STOPPED" || task.lastStatus === "DEPROVISIONING") {
    const reason = task?.stoppedReason ?? "task not found";
    await setStatus(s.id, "FAILED", { reason });
    return { ...s, status: "FAILED", reason };
  }
  const ip = task.attachments
    ?.flatMap((a) => a.details ?? [])
    .find((d) => d.name === "privateIPv4Address")?.value;
  if (!ip || task.lastStatus !== "RUNNING") return s;
  try {
    const res = await fetch(`http://${ip}:${config.workspacePort}/healthz`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return s;
  } catch {
    return s;
  }
  await setStatus(s.id, "RUNNING", { ip });
  return { ...s, status: "RUNNING", ip };
}

export async function stopSession(s: Session, reason: string): Promise<void> {
  if (s.status === "STOPPED" || s.status === "FAILED") return;
  await ecs.send(new StopTaskCommand({ cluster: config.clusterArn, task: s.taskArn, reason }));
  await setStatus(s.id, "STOPPED", { reason });
}

export async function touch(id: string): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: config.tableName,
      Key: { id },
      UpdateExpression: "SET lastActivity = :t",
      ConditionExpression: "attribute_exists(id)",
      ExpressionAttributeValues: { ":t": now() },
    }),
  );
}
