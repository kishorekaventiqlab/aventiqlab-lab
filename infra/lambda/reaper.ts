// Runs every minute. Stops workspace tasks that are idle (no editor connected
// for IDLE_MINUTES), past the hard limit, stuck starting, or already dead.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DescribeTasksCommand, ECSClient, StopTaskCommand } from "@aws-sdk/client-ecs";

const ecs = new ECSClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE_NAME!;
const CLUSTER = process.env.CLUSTER_ARN!;
const IDLE = Number(process.env.IDLE_MINUTES ?? 15) * 60;
const MAX = Number(process.env.MAX_SESSION_MINUTES ?? 120) * 60;
const START_LIMIT = 10 * 60;

interface Row {
  id: string;
  status: string;
  taskArn: string;
  createdAt: number;
  lastActivity: number;
}

async function live(): Promise<Row[]> {
  const rows: Row[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const out = await ddb.send(
      new ScanCommand({
        TableName: TABLE,
        FilterExpression: "#s IN (:a, :b)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":a": "STARTING", ":b": "RUNNING" },
        ExclusiveStartKey,
      }),
    );
    rows.push(...((out.Items ?? []) as Row[]));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

async function finish(row: Row, status: "STOPPED" | "FAILED", reason: string) {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { id: row.id },
      UpdateExpression: "SET #s = :s, reason = :r",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":s": status, ":r": reason },
    }),
  );
  console.log(JSON.stringify({ msg: "session ended", id: row.id, status, reason }));
}

export async function handler() {
  const rows = await live();
  if (rows.length === 0) return { live: 0 };
  const now = Math.floor(Date.now() / 1000);

  // Which tasks are still alive?
  const alive = new Map<string, string>();
  for (let i = 0; i < rows.length; i += 100) {
    const out = await ecs.send(
      new DescribeTasksCommand({ cluster: CLUSTER, tasks: rows.slice(i, i + 100).map((r) => r.taskArn) }),
    );
    for (const t of out.tasks ?? []) if (t.taskArn && t.lastStatus) alive.set(t.taskArn, t.lastStatus);
  }

  let stopped = 0;
  for (const row of rows) {
    const state = alive.get(row.taskArn);
    if (!state || state === "STOPPED" || state === "DEPROVISIONING") {
      await finish(row, row.status === "STARTING" ? "FAILED" : "STOPPED", "task exited");
      continue;
    }
    let reason: string | undefined;
    if (row.status === "STARTING" && now - row.createdAt > START_LIMIT) reason = "start timeout";
    else if (now - row.createdAt > MAX) reason = "session time limit";
    else if (now - row.lastActivity > IDLE) reason = "idle timeout";
    if (!reason) continue;
    await ecs.send(new StopTaskCommand({ cluster: CLUSTER, task: row.taskArn, reason }));
    await finish(row, "STOPPED", reason);
    stopped++;
  }
  return { live: rows.length, stopped };
}
