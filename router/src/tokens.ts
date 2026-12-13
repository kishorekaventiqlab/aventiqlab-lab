// Small HMAC-signed tokens: base64url(JSON payload) + "." + base64url(HMAC-SHA256).
// Used for the one-time launch token in the URL and for the session cookie.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface TokenPayload {
  sid: string; // session id
  kind: "launch" | "cookie";
  exp: number; // unix seconds
}

const b64 = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

export function sign(payload: TokenPayload, key: string): string {
  const body = b64(JSON.stringify(payload));
  const mac = createHmac("sha256", key).update(body).digest();
  return `${body}.${b64(mac)}`;
}

export function verify(
  token: string | undefined,
  key: string,
  expect: { sid: string; kind: TokenPayload["kind"] },
): boolean {
  if (!token) return false;
  const [body, mac] = token.split(".");
  if (!body || !mac) return false;
  const want = createHmac("sha256", key).update(body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return false;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as TokenPayload;
    return p.sid === expect.sid && p.kind === expect.kind && p.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

export function safeEqual(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
