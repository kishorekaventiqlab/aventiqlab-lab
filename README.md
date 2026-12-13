# aventiqlab-lab
Research & Experiments

## PoC: browser VS Code workspaces on AWS

Each **Start workspace** launches a fresh ECS Fargate task running
[code-server](https://github.com/coder/code-server) with a challenge project
preloaded. The browser reaches it through CloudFront and a session router,
and the task stops on its own when idle. Integration with the AventiqLab
login and challenge flow is a later step.

```
Browser ──HTTPS/WSS──▶ CloudFront ──VPC origin──▶ internal ALB ──▶ router (Fargate)
                                                                       │ RunTask / proxy
                                                                       ▼
                                                    workspace task per session (Fargate,
                                                    private subnet, no IAM role)
DynamoDB: sessions          Lambda (every minute): stop idle / expired tasks
```

### Layout

| Path | What |
|---|---|
| `images/base/` | code-server base image: non-root, no sudo, auth off, telemetry off |
| `images/challenge-sample/` | Sample Python challenge: Python, pytest, Python extension (Open VSX), project files |
| `router/` | Node/TypeScript session API and authenticating HTTP + WebSocket proxy |
| `infra/` | AWS CDK app (TypeScript): VPC, ECR, ECS, ALB, CloudFront, DynamoDB, reaper Lambda |
| `scripts/push-image.sh` | Build the images and push the challenge image to ECR |

### Deploy

Needs Docker running, AWS credentials and Node 22.

```bash
cd infra && npm ci && npx cdk deploy       # ~10–15 min the first time
cd .. && scripts/push-image.sh             # build + push the challenge image
```

Get the URL and API key:

```bash
aws cloudformation describe-stacks --stack-name AventiqWorkspacePoc \
  --query "Stacks[0].Outputs" --output table
aws secretsmanager get-secret-value --query SecretString --output text \
  --secret-id <ApiKeySecretArn from the outputs>
```

Open the URL, paste the API key and click **Start workspace**.

### Session rules

- **Start:** `POST /api/sessions` runs a task; the page polls until code-server
  is healthy, then opens `/s/<session>/` with a one-time token that becomes an
  HttpOnly cookie scoped to that path.
- **Idle:** stopped after 15 minutes with no editor tab connected.
- **Hard limit:** 2 hours per session.
- **Backstop:** code-server itself exits after 30 idle minutes.
- Sessions are disposable: nothing is saved when the task stops.

### Run the image locally

```bash
docker build --platform linux/arm64 -t aventiq-workspace-base:latest images/base
docker build --platform linux/arm64 -t aventiq-challenge-sample:latest images/challenge-sample
docker run --rm -p 127.0.0.1:8080:8080 aventiq-challenge-sample:latest   # http://localhost:8080
```

### Cost and teardown

While deployed: roughly $1–2 a day fixed (NAT gateway, ALB, one router task),
plus about $0.04 per workspace hour (1 vCPU, 2 GB, ARM). Remove everything with:

```bash
cd infra && npx cdk destroy
```

### Not in the PoC yet

AventiqLab login, per-challenge build pipeline, outbound allowlist (egress is
open), WAF, warm pool, saving work between sessions, separate AWS account.
