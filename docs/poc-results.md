# PoC results: browser VS Code on ECS Fargate

**Date:** 13 Dec 2026 · **Where:** a dev AWS account, ap-south-1 (Mumbai),
tested from India · **Stack:** `AventiqWorkspacePoc` (see the [README](../README.md))

**Verdict: doable.** A learner can get a fresh VS Code workspace with the challenge
project preloaded, on demand, through CloudFront, in under 30 seconds, and it stops
on its own when they leave.

## What was tested

| Check | Result |
|---|---|
| Deploy from scratch (`cdk deploy`) | ✅ 57 resources, about 15.5 min (most of it CloudFront) |
| Cold start: API call → code-server healthy | ✅ **28 s** and **26 s** (two runs) |
| Editor through CloudFront → VPC origin → ALB → router → task | ✅ Loads with the project open and the README preview |
| Terminal (WebSocket through CloudFront) | ✅ Interactive, runs as `coder`, Python 3.13.5 venv active |
| Edit, save, run tests | ✅ `pytest`: 5 failed before solving, 5 passed after |
| Python extension from Open VSX | ✅ Active, picks the venv interpreter |
| AWS credentials inside the workspace | ✅ None: no task role, the credentials endpoint returns nothing |
| No cookie on `/s/<id>/` | ✅ 403 |
| Session B's launch token on session A's path | ✅ 403 |
| API without key | ✅ 401 |
| Stop via `DELETE /api/sessions/<id>` | ✅ Task gone within 20 s |
| Idle auto-stop (tab closed, 15 min) | ⚠️ Not confirmed: stopped manually before the 15 min passed. The reaper Lambda runs every minute without errors; re-test in the next run |

## Numbers

- **Image size:** 443 MB compressed in ECR (1.7 GB uncompressed). Pull time is
  most of the cold start.
- **Workspace task:** 1 vCPU, 2 GB, ARM64, about $0.04 per hour.
- **Fixed cost while deployed:** about $1–2 a day (NAT gateway, ALB, one router task).

## Issues found and fixed during the test

1. code-server showed a "confirm before leaving" prompt when the tab was closed.
   Fixed with `window.confirmBeforeClose: never`.
2. VS Code's built-in Copilot/Chat panel was visible. Disabled with
   `chat.disableAIFeatures: true`.
3. Upstream code-server image gives `coder` passwordless sudo. Removed.
4. `push-image.sh` parsed `$TAG…` as a variable name. Fixed.

## Not yet tested

- Idle auto-stop end to end (tab closed → reaper stops the task after 15 min).
- An open but untouched tab for 30–60+ min through CloudFront (reconnect behavior).
  Note that an open tab counts as active, so it only stops at the 2 h limit.
- Many concurrent sessions, `RunTask` rate limits, Fargate vCPU quota.
- Latency from outside India.

## Learnings for the integration plan

- **"Idle" needs a definition.** Today, idle = no editor tab connected. VS Code
  keeps its WebSocket busy even when nobody types, so "tab open but learner away"
  needs a client-side signal (keyboard/mouse activity) reported by the AventiqLab UI.
- **Cold start ~27 s is acceptable with a progress screen.** To go faster: slim the
  image (start from Debian slim + code-server release tarball instead of the
  upstream image), or keep a small warm pool for popular challenges.
- **The router is generic.** Only `POST /api/sessions` (who may start which
  challenge) and the launch page need to change to use the AventiqLab login.
  The token → cookie → proxy flow can stay as is.
- **The workspace address is tied to one browser.** The cookie lives in the window
  that opened the launch link; pasting `/s/<id>/?folder=…` into another window
  (e.g. Incognito) gives "Not signed in". Correct behavior, but confusing: the
  AventiqLab UI should always open workspaces through a fresh signed link, and the
  403 page should explain this and link back.
- **Per-challenge image = per-challenge task definition** (or a task definition
  per size with the image chosen at start). The session API needs a `challengeId`.
- **Before real learners:** egress allowlist, WAF, separate AWS account, save and
  restore of work if needed, alarms and a concurrency cap.

## Clean up

```bash
cd infra && npx cdk destroy
```
