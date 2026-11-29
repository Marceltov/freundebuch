// What freundebuch adds around the OAuth server (auth.ts): the discovery documents, the few of its routes a client may reach, the check of
// the authorize page's request, and its answer once the person has signed in at authentik. Without PUBLIC_URL everything here is 404.
import { oauthProviderAuthServerMetadata, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { makeSignature } from "better-auth/crypto";
import { logger } from "../core/log";
import { readCapped, seeOther } from "../http/request";
import { endOld, oauth, type Auth } from "./auth";

const log = logger("oauth");
// Browser-based MCP clients call these cross-origin. None of them reads a cookie, so any origin may.
const cors = { "Access-Control-Allow-Origin": "*" };
const notFound = () => new Response("not found", { status: 404 });
// What the metadata names but freundebuch doesn't serve: introspection needs a confidential client, which no MCP client is.
const UNSERVED = ["introspection_endpoint", "introspection_endpoint_auth_methods_supported", "introspection_endpoint_auth_signing_alg_values_supported"];

const preflight = (methods: string) =>
  new Response(null, {
    status: 204,
    headers: { ...cors, "Access-Control-Allow-Methods": methods, "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version" },
  });
export const metadataPreflight = (): Response => preflight("GET");

/** RFC 9728: /mcp, whose tokens the OAuth server issues. */
export async function protectedResourceRoute(): Promise<Response> {
  const o = await oauth();
  if (!o) return notFound();
  const body = { resource: `${o.base}/mcp`, authorization_servers: [`${o.base}/api/auth`], bearer_methods_supported: ["header"] };
  return Response.json({ ...body, scopes_supported: ["openid", "offline_access"] }, { headers: cors });
}

/** RFC 8414, at /.well-known/oauth-authorization-server and below it the issuer's path (/api/auth). */
export async function authServerRoute(req: Request): Promise<Response> {
  const o = await oauth();
  if (!o) return notFound();
  const res = await oauthProviderAuthServerMetadata(o.auth)(req);
  const body = (await res.json()) as Record<string, unknown>;
  for (const k of UNSERVED) delete body[k];
  return Response.json(body, { status: res.status, headers: cors });
}

const OPEN = /^\/api\/auth\/(oauth2\/(authorize|token|register|revoke)|jwks)$/;
const MAX_BODY = 16 * 1024;

/** /api/auth/*: the steps an MCP client passes through. Better Auth's other routes (sessions, sign-in, consent) are 404. */
export async function authRoute(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  const o = OPEN.test(path) ? await oauth() : undefined;
  if (!o) return notFound();
  const cross = !path.endsWith("/authorize");
  if (req.method === "OPTIONS") return cross ? preflight("GET, POST") : notFound();
  let pass = req;
  if (req.method === "POST") {
    const body = await readCapped(req, MAX_BODY);
    if (!body) return Response.json({ error: "invalid_request" }, { status: 413, headers: cors });
    if (path.endsWith("/register") && !registrable(body)) return Response.json({ error: "invalid_client_metadata" }, { status: 400, headers: cors });
    pass = new Request(req.url, { method: "POST", headers: req.headers, body: body as BodyInit });
  }
  if (path.endsWith("/token")) await endOld(o.auth);
  const res = await o.auth.handler(pass);
  if (!cross) return res;
  const out = new Response(res.body, res);
  out.headers.set("Access-Control-Allow-Origin", "*");
  return out;
}

const printable = (s: string) => s.length <= 100 && !/[\p{Cc}\p{Cf}]/u.test(s);

// The name is shown on the authorize page: no control or format characters (a bidi override could disguise it). A registration is a row
// anyone can make, so it stays small.
function registrable(bytes: Uint8Array): boolean {
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes));
    const uris: unknown = body.redirect_uris;
    const named = body.client_name === undefined || (typeof body.client_name === "string" && printable(body.client_name));
    return named && Array.isArray(uris) && uris.length > 0 && uris.length <= 5 && uris.every((u) => typeof u === "string" && u.length <= 512);
  } catch {
    return false;
  }
}

/** The authorize request as the page shows it. `reason` is for the page to word; nothing here is shown as it is. */
export type Checked =
  { kind: "page"; clientName: string; redirectHost: string; query: string } | { kind: "error"; reason: "unknown_client" | "bad_redirect_uri" | "expired" };

// The request the OAuth server signed for the page (without the page's own parameters), or null when it isn't one, was changed or is
// older than 10 minutes.
async function signedQuery(auth: Auth, params: URLSearchParams): Promise<string | null> {
  if (!params.has("sig")) return null;
  const q = new URLSearchParams(params);
  for (const own of ["error", "retry"]) q.delete(own);
  const s = q.toString();
  return (await verifyOAuthQueryParams(s, (await auth.$context).secret)) ? s : null;
}

/** For the page (GET) and the sign-in's POST alike. The client's name is its own claim. */
export async function checkAuthorize(params: URLSearchParams): Promise<Checked> {
  const o = await oauth();
  const query = o ? await signedQuery(o.auth, params) : null;
  if (!o || !query) {
    const error = params.get("error") ?? "";
    if (/client/.test(error)) return { kind: "error", reason: "unknown_client" };
    return { kind: "error", reason: /redirect/.test(error) ? "bad_redirect_uri" : "expired" };
  }
  const signed = new URLSearchParams(query);
  const client = await o.auth.api.getOAuthClientPublicPrelogin({ body: { client_id: signed.get("client_id") ?? "", oauth_query: query } }).catch(() => null);
  const redirect = signed.get("redirect_uri") ?? "";
  if (!client || !URL.canParse(redirect)) return { kind: "error", reason: "unknown_client" };
  const redirectHost = new URL(redirect).host;
  const name = client.client_name;
  return { kind: "page", clientName: typeof name === "string" && name && printable(name) ? name : redirectHost, redirectHost, query };
}

/**
 * Back to the client with a code, after the sign-in of user `uid`, or null when the request has expired meanwhile. The sign-in is the
 * consent: a session of this user answers the OAuth server's consent step and is never sent to the browser. `query` comes from checkAuthorize.
 */
export async function grant(query: string, uid: string): Promise<Response | null> {
  const o = await oauth();
  if (!o) return null;
  const { adapter, internalAdapter, authCookies, secret } = await o.auth.$context;
  if (!(await internalAdapter.findUserById(uid))) {
    const data = { id: uid, email: `${uid}@user.invalid`, name: "", emailVerified: false, createdAt: new Date(), updatedAt: new Date() };
    await adapter.create({ model: "user", data, forceAllowId: true });
  }
  const session = await internalAdapter.createSession(uid, false);
  const cookie = `${authCookies.sessionToken.name}=${session.token}.${await makeSignature(session.token, secret)}`;
  const r = await o.auth.api.oauth2Consent({ body: { accept: true, oauth_query: query }, headers: new Headers({ cookie }) }).catch(() => null);
  if (!r?.url) return null;
  log.info("authorization granted"); // never the client's self-chosen name
  return seeOther(r.url);
}
