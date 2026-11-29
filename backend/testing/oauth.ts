// Tests only: an MCP client going through the OAuth server as a client and a browser would, and access tokens without the detour.
import { createHash, randomBytes } from "node:crypto";
import { connections } from "sesamcp/mcp";
import { oauth } from "../oauth/auth";
import { authRoute, grant } from "../oauth/routes";
import type { Viewer } from "../core/types";

export const BASE = "http://localhost:3000";
export const CB = "https://claude.ai/api/mcp/auth_callback";
export const API = `${BASE}/api/v1`;
const AUTH = `${BASE}/api/auth/oauth2`;

const json = (path: string, body: unknown) =>
  authRoute(new Request(`${AUTH}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
export const register = (body: Record<string, unknown> = {}) =>
  json("register", { client_name: "Claude", redirect_uris: [CB], token_endpoint_auth_method: "none", ...body });
export const token = (fields: Record<string, string>) =>
  authRoute(
    new Request(`${AUTH}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
  );

/** A registered client and where its authorize request sends the browser; `extra` with an empty value drops a parameter. */
export async function authorize(extra: Record<string, string> = {}, client: Record<string, unknown> = {}) {
  const id = extra.client_id ?? (await (await register(client)).json()).client_id;
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: CB,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "a b&c",
    resource: `${BASE}/mcp`,
    scope: "openid offline_access",
    ...extra,
  });
  for (const [k, v] of [...q]) if (v === "") q.delete(k);
  const res = await authRoute(new Request(`${AUTH}/authorize?${q}`));
  const page = new URL(res.headers.get("location") ?? "/none", BASE);
  return { id: id as string, verifier, page, query: page.search.slice(1) };
}

/** A code for `v`, as the sign-in gives it. */
export async function code(v: Viewer, extra: Record<string, string> = {}, client: Record<string, unknown> = {}) {
  const a = await authorize(extra, client);
  const res = await grant(a.query, v.userId);
  const loc = new URL(res!.headers.get("location")!);
  return { ...a, loc, code: loc.searchParams.get("code")! };
}
export const exchange = (c: { id: string; verifier: string; code: string }, extra: Record<string, string> = {}) =>
  token({ grant_type: "authorization_code", code: c.code, client_id: c.id, redirect_uri: CB, code_verifier: c.verifier, resource: `${BASE}/mcp`, ...extra });

/** An access token for `aud`, of `uid` through a client they allow. `at` (ms) is when it was issued. */
export async function accessToken(aud: string, uid: string, at = Date.now()): Promise<string> {
  const { auth } = (await oauth())!;
  const ctx = await auth.$context;
  if (!(await connections(auth, uid)).length) {
    const old = { createdAt: new Date(Date.now() - 86400_000), updatedAt: new Date() };
    if (!(await ctx.internalAdapter.findUserById(uid)))
      await ctx.adapter.create({ model: "user", data: { id: uid, email: `${uid}@user.invalid`, name: "", emailVerified: false, ...old }, forceAllowId: true });
    const clientId = `test-${uid}`;
    if (!(await ctx.adapter.findOne({ model: "oauthClient", where: [{ field: "clientId", value: clientId }] })))
      await ctx.adapter.create({ model: "oauthClient", data: { clientId, redirectUris: [CB], ...old } as Record<string, unknown> });
    await ctx.adapter.create({ model: "oauthConsent", data: { userId: uid, clientId, scopes: ["openid"], ...old } as Record<string, unknown> });
  }
  const [{ client_id }] = await connections(auth, uid);
  const iat = Math.floor(at / 1000);
  const payload = { iss: `${BASE}/api/auth`, sub: uid, azp: client_id, aud, iat, exp: iat + 600 };
  return (await auth.api.signJWT({ body: { payload } })).token;
}
