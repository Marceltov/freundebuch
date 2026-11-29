// Who is asking. A browser carries the signed fb_identity cookie (set by the OIDC callback); an MCP client or a script
// carries an OAuth access token as `Authorization: Bearer`. Either names a user id, which must still be a user. There is
// no open mode and no password: everything but the sign-in itself, /health and the OAuth endpoints needs one of the two.
import { createHash, timingSafeEqual } from "node:crypto";
import { AuthError } from "../core/errors";
import { cookie, sameOrigin, seeOther } from "../http/request";
import type { Viewer } from "../core/types";
import { viewerById } from "../core/users";
import { viewerFromToken } from "../oauth/auth";
import { verify } from "./tokens";

export const IDENTITY_COOKIE = "fb_identity";

// Hash both sides so lengths match and timingSafeEqual never throws.
export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

// The token of `Authorization: Bearer <token>` (scheme in any case, RFC 9110), or "" when there is none.
export const bearerOf = (authorization: string | null): string => /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1] ?? "";

/** Whether the identity cookie's value is one we signed and hasn't expired. For the proxy, which can't ask the database. */
export const identityOk = (value: string | undefined): boolean => !!value && verify("identity", value) !== null;

/**
 * The signed-in viewer of a request to the API, or null. An Authorization header decides alone, with an access token for
 * `${publicUrl}/api/v1` (a token for /mcp isn't one, RFC 8707): a bad bearer is not rescued by a cookie. The cookie counts on a GET or
 * HEAD, and on anything else only from this instance's own pages: SameSite=Lax keeps it off cross-site subrequests, and the Origin check
 * covers a cross-site form POST in a browser that would send it. /mcp takes no cookie at all (mcp/mcp.ts).
 */
export async function viewerFromRequest(req: Request): Promise<Viewer | null> {
  const h = req.headers;
  if (h.has("authorization")) return viewerFromToken(req);
  if (!["GET", "HEAD"].includes(req.method) && !sameOrigin(h)) return null;
  return viewerFromCookie(cookie(h, IDENTITY_COOKIE));
}

/** The signed-in viewer of a request to the API; AuthError (401) when there is none. */
export async function requireViewer(req: Request): Promise<Viewer> {
  const v = await viewerFromRequest(req);
  if (!v) throw new AuthError();
  return v;
}

/** The viewer an identity cookie's value names, for pages (server components read the cookie themselves); null when it
 * doesn't verify or the user is gone. Pages are GETs, so no Origin check. */
export async function viewerFromCookie(value: string | undefined): Promise<Viewer | null> {
  const uid = value ? verify("identity", value)?.uid : undefined;
  return typeof uid === "string" ? viewerById(uid) : null;
}

// POST /logout: drops the browser's cookie. The cookie itself stays valid until it expires (ADR 0003). Relative Location,
// so it stays correct behind a reverse proxy.
export const logoutRoute = (): Response => seeOther("/login", { "Set-Cookie": `${IDENTITY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` });
