// Stateless signed values: the fb_identity sign-in cookie and the cookie of a sign-in in flight.
// base64url(JSON payload) "." base64url(HMAC-SHA256). The key is derived from the server secret, so rotating
// FREUNDEBUCH_SECRET invalidates every cookie signed here (ADR 0003).
import { createHmac, timingSafeEqual } from "node:crypto";
import { secret } from "../core/secret";

// `uid` is the signed-in user's id. `authorize` is the MCP client's request the sign-in answers, as the OAuth server signed it.
export type Payloads = {
  identity: { uid: string }; // the fb_identity session cookie
  oidc: { state: string; nonce: string; verifier: string; next?: string; authorize?: string }; // a sign-in in flight
};
export type Kind = keyof Payloads;
export const TTL = { identity: 604800, oidc: 600 } as const;

// Derived per call: secret() is cached, and tests rotate it. The label keeps this key apart from any other use of the secret.
const key = (): Buffer => createHmac("sha256", secret()).update("freundebuch-oauth-v1").digest();

const mac = (body: string) => createHmac("sha256", key()).update(body).digest();

export function sign<K extends Kind>(t: K, p: Payloads[K], now = Date.now()): string {
  const claims = { ...p, t, exp: Math.floor(now / 1000) + TTL[t] };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${body}.${mac(body).toString("base64url")}`;
}

export function verify<K extends Kind>(t: K, token: string, now = Date.now()): (Payloads[K] & { exp?: number }) | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const want = mac(body);
  const got = Buffer.from(sig, "base64url");
  // The round trip rejects non-canonical encodings (the last char of a 32-byte MAC has spare bits).
  if (got.length !== want.length || got.toString("base64url") !== sig || !timingSafeEqual(got, want)) return null;
  // Only a token we signed gets parsed and its claims trusted.
  let claims: { t?: unknown; exp?: unknown };
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
  if (!claims || typeof claims !== "object" || claims.t !== t) return null;
  if (!(typeof claims.exp === "number" && now <= claims.exp * 1000)) return null;
  return claims as Payloads[K] & { exp?: number };
}
