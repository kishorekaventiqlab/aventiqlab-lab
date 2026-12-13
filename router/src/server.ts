// Session router.
//
//   GET  /                      start page (PoC launcher)
//   POST /api/sessions          start a workspace task          (x-api-key)
//   GET  /api/sessions/:id      poll status; returns launch URL  (x-api-key)
//   DEL  /api/sessions/:id      stop the workspace               (x-api-key)
//   *    /s/:id/...             authenticated proxy (HTTP + WebSocket) to that task
//
// Auth for /s/:id: the launch URL carries a short-lived signed token (?t=...).
// The first request swaps it for an HttpOnly cookie scoped to /s/:id/, which
// every later request and WebSocket upgrade must present.
import http from "node:http";
import type { Duplex } from "node:stream";
import httpProxy from "http-proxy";
import { config } from "./config.js";
import { createSession, getSession, refresh, stopSession, touch, type Session } from "./sessions.js";
import { safeEqual, sign, verify } from "./tokens.js";
import { startPage, endedPage } from "./pages.js";

const COOKIE = "aq_ws";
const LAUNCH_TOKEN_SECONDS = 120;
const ACTIVITY_WRITE_SECONDS = 60;
const ID = /^[0-9a-f-]{36}$/;

const proxy = httpProxy.createProxyServer({ ws: true, xfwd: true });
proxy.on("error", (err, _req, resOrSocket) => {
  console.error("proxy error", err.message);
  if (resOrSocket instanceof http.ServerResponse) {
    if (!resOrSocket.headersSent) resOrSocket.writeHead(502, { "content-type": "text/plain" });
    resOrSocket.end("Workspace unreachable");
  } else {
    (resOrSocket as Duplex).destroy();
  }
});

// ---- small caches ----------------------------------------------------------
const targetCache = new Map<string, { ip: string; at: number }>();
async function target(id: string): Promise<string | undefined> {
  const hit = targetCache.get(id);
  if (hit && Date.now() - hit.at < 15_000) return hit.ip;
  const s = await getSession(id);
  if (!s || s.status !== "RUNNING" || !s.ip) {
    targetCache.delete(id);
    return undefined;
  }
  targetCache.set(id, { ip: s.ip, at: Date.now() });
  return s.ip;
}

// Activity: an open WebSocket (an open editor tab) counts as activity.
const openSockets = new Map<string, number>();
const lastWrite = new Map<string, number>();
function markActive(id: string) {
  const t = Date.now();
  if (t - (lastWrite.get(id) ?? 0) < ACTIVITY_WRITE_SECONDS * 1000) return;
  lastWrite.set(id, t);
  touch(id).catch((e) => console.error("touch failed", id, e.message));
}
setInterval(() => {
  for (const [id, n] of openSockets) if (n > 0) markActive(id);
}, ACTIVITY_WRITE_SECONDS * 1000).unref();

// ---- helpers ---------------------------------------------------------------
function json(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function cookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function launchUrl(s: Session): string {
  const exp = Math.floor(Date.now() / 1000) + LAUNCH_TOKEN_SECONDS;
  return `/s/${s.id}/?t=${sign({ sid: s.id, kind: "launch", exp }, config.signingKey)}`;
}

function publicView(s: Session) {
  return {
    id: s.id,
    status: s.status,
    reason: s.reason,
    createdAt: s.createdAt,
    url: s.status === "RUNNING" ? launchUrl(s) : undefined,
  };
}

/** Split /s/<id>/rest -> { id, rest } */
function parseWorkspacePath(url: string): { id: string; rest: string } | undefined {
  const m = /^\/s\/([^/?]+)(\/.*|\?.*)?$/.exec(url);
  if (!m || !ID.test(m[1])) return undefined;
  return { id: m[1], rest: m[2] ?? "" };
}

// ---- API -------------------------------------------------------------------
async function api(req: http.IncomingMessage, res: http.ServerResponse, path: string) {
  if (!safeEqual(req.headers["x-api-key"] as string | undefined, config.apiKey)) {
    return json(res, 401, { error: "invalid api key" });
  }
  if (path === "/api/sessions" && req.method === "POST") {
    const s = await createSession();
    console.log("session started", s.id, s.taskArn);
    return json(res, 202, publicView(s));
  }
  const m = /^\/api\/sessions\/([0-9a-f-]{36})$/.exec(path);
  if (!m) return json(res, 404, { error: "not found" });
  const s = await getSession(m[1]);
  if (!s) return json(res, 404, { error: "no such session" });
  if (req.method === "GET") return json(res, 200, publicView(await refresh(s)));
  if (req.method === "DELETE") {
    await stopSession(s, "stopped by user");
    targetCache.delete(s.id);
    console.log("session stopped", s.id);
    return json(res, 200, { id: s.id, status: "STOPPED" });
  }
  return json(res, 405, { error: "method not allowed" });
}

// ---- workspace proxy -------------------------------------------------------
async function workspace(req: http.IncomingMessage, res: http.ServerResponse, id: string, rest: string) {
  // /s/<id> -> /s/<id>/ so code-server's relative URLs resolve.
  if (rest === "" || rest.startsWith("?")) {
    res.writeHead(302, { location: `/s/${id}/${rest}` });
    return res.end();
  }

  // Launch token -> cookie, then redirect to a clean URL.
  const u = new URL(rest, "http://x");
  const t = u.searchParams.get("t");
  if (t) {
    if (!verify(t, config.signingKey, { sid: id, kind: "launch" })) {
      res.writeHead(403, { "content-type": "text/plain" });
      return res.end("Launch link expired or invalid. Start the workspace again.");
    }
    const exp = Math.floor(Date.now() / 1000) + config.maxSessionMinutes * 60;
    const value = sign({ sid: id, kind: "cookie", exp }, config.signingKey);
    u.searchParams.delete("t");
    res.writeHead(302, {
      "set-cookie": `${COOKIE}=${value}; Path=/s/${id}/; HttpOnly; Secure; SameSite=Lax; Max-Age=${config.maxSessionMinutes * 60}`,
      location: `/s/${id}${u.pathname}${u.search}`,
      "cache-control": "no-store",
    });
    return res.end();
  }

  if (!verify(cookie(req, COOKIE), config.signingKey, { sid: id, kind: "cookie" })) {
    res.writeHead(403, { "content-type": "text/plain" });
    return res.end("Not signed in to this workspace.");
  }
  const ip = await target(id);
  if (!ip) {
    res.writeHead(410, { "content-type": "text/html" });
    return res.end(endedPage);
  }
  markActive(id);
  req.url = rest;
  proxy.web(req, res, { target: `http://${ip}:${config.workspacePort}` });
}

// ---- server ----------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const url = req.url ?? "/";
    const path = url.split("?")[0];
    if (path === "/healthz") return json(res, 200, { ok: true });
    if (path === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      return res.end(startPage);
    }
    if (path.startsWith("/api/")) return await api(req, res, path);
    const ws = parseWorkspacePath(url);
    if (ws) return await workspace(req, res, ws.id, ws.rest);
    json(res, 404, { error: "not found" });
  } catch (e) {
    console.error("request failed", req.method, req.url, e);
    if (!res.headersSent) json(res, 500, { error: "internal error" });
    else res.end();
  }
});

server.on("upgrade", async (req, socket, head) => {
  try {
    const ws = parseWorkspacePath(req.url ?? "");
    if (!ws || !verify(cookie(req, COOKIE), config.signingKey, { sid: ws.id, kind: "cookie" })) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const ip = await target(ws.id);
    if (!ip) {
      socket.end("HTTP/1.1 410 Gone\r\n\r\n");
      return;
    }
    openSockets.set(ws.id, (openSockets.get(ws.id) ?? 0) + 1);
    socket.once("close", () => {
      const n = (openSockets.get(ws.id) ?? 1) - 1;
      if (n <= 0) openSockets.delete(ws.id);
      else openSockets.set(ws.id, n);
    });
    markActive(ws.id);
    req.url = ws.rest;
    proxy.ws(req, socket, head, { target: `http://${ip}:${config.workspacePort}` });
  } catch (e) {
    console.error("upgrade failed", e);
    socket.destroy();
  }
});

// Long-lived editor connections: let the ALB decide idle timeouts, not Node.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 0;
server.listen(config.port, () => console.log(`router listening on :${config.port}`));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    console.log(`${sig}, shutting down`);
    server.close();
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
