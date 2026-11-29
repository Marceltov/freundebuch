import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connections } from "sesamcp/mcp";
import { viewerFromRequest } from "../auth/session";
import { TTL } from "../auth/tokens";
import { logTo } from "../core/log";
import { resetSecretForTests } from "../core/secret";
import type { Viewer } from "../core/types";
import { userFromOidc } from "../core/users";
import { resetDbForTests } from "../db/testing";
import { mcpRoute } from "../mcp/mcp";
import { API, authorize, BASE, CB, code, exchange, register, token } from "../testing/oauth";
import { GRANT_TTL, oauth } from "./auth";
import { authRoute, authServerRoute, checkAuthorize, grant, metadataPreflight, protectedResourceRoute } from "./routes";

const MCP = `${BASE}/mcp`;
const DAY = 86400_000;
let ann: Viewer;

beforeEach(async () => {
  vi.stubEnv("PUBLIC_URL", BASE);
  vi.stubEnv("FREUNDEBUCH_SECRET", "test-secret-".padEnd(32, "x"));
  resetSecretForTests();
  await resetDbForTests();
  ann = await userFromOidc({ sub: "ann", name: "Ann" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetSecretForTests();
});

const get = (path: string) => new Request(BASE + path);
const asApi = (t: string) => viewerFromRequest(new Request(`${API}/x`, { headers: { host: "localhost:3000", authorization: `Bearer ${t}` } }));
const asMcp = async (t: string) =>
  (
    await mcpRoute(
      new Request(MCP, {
        method: "POST",
        headers: {
          authorization: `Bearer ${t}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    )
  ).status;
const refresh = (c: { id: string }, refresh_token: string) => token({ grant_type: "refresh_token", refresh_token, client_id: c.id });
const at = (ms: number) => vi.useFakeTimers({ now: ms, toFake: ["Date"] });

describe("flow", () => {
  test("register, authorize, sign in, exchange, use the access token on /mcp only", async () => {
    const a = await authorize();
    expect(a.page.pathname).toBe("/oauth/authorize");
    expect(await checkAuthorize(a.page.searchParams)).toEqual({ kind: "page", clientName: "Claude", redirectHost: "claude.ai", query: a.query });
    const c = await code(ann);
    expect(`${c.loc.origin}${c.loc.pathname}`).toBe(CB);
    expect(c.loc.searchParams.get("state")).toBe("a b&c");
    expect(c.loc.searchParams.get("iss")).toBe(`${BASE}/api/auth`);
    const res = await exchange(c);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 600 });
    expect(await asMcp(body.access_token)).toBe(200);
    expect(await asApi(body.access_token)).toBeNull();
  });

  test("a token for /api/v1 opens the API and not /mcp", async () => {
    const c = await code(ann, { resource: API }, { resources: [API] });
    const { access_token } = await (await exchange(c, { resource: API })).json();
    expect(await asApi(access_token)).toEqual(ann);
    expect(await asMcp(access_token)).toBe(401);
  });

  test("connecting again as the same user keeps one account, and gives the browser no cookie", async () => {
    await code(ann);
    const a = await authorize();
    const res = await grant(a.query, ann.userId);
    expect(res!.headers.getSetCookie()).toEqual([]);
    const { auth } = (await oauth())!;
    expect(await (await auth.$context).adapter.count({ model: "user", where: [{ field: "id", value: ann.userId }] })).toBe(1);
    expect(await connections(auth, ann.userId)).toHaveLength(2);
  });

  test("refresh rotates; the old refresh token is spent", async () => {
    const c = await code(ann);
    const first = await (await exchange(c)).json();
    const second = await (await refresh(c, first.refresh_token)).json();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await asMcp(second.access_token)).toBe(200);
    const again = await refresh(c, first.refresh_token);
    expect(again.status).toBe(400);
    expect((await again.json()).error).toBe("invalid_grant");
  });

  test("the refresh chain outlives the browser's 7 days and ends after 90", async () => {
    const c = await code(ann);
    let { refresh_token } = await (await exchange(c)).json();
    const start = Date.now();
    expect(TTL.identity).toBeLessThan(29 * 86400);
    // Refreshed every 29 days (a refresh token itself lasts 30).
    for (const day of [29, 58, 87]) {
      at(start + day * DAY);
      const res = await refresh(c, refresh_token);
      expect(res.status, `day ${day}`).toBe(200);
      ({ refresh_token } = await res.json());
    }
    at(start + (GRANT_TTL + 2) * 1000);
    const res = await refresh(c, refresh_token);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_grant");
  });

  test("a changed secret ends every connection", async () => {
    const c = await code(ann);
    const t = await (await exchange(c)).json();
    vi.stubEnv("FREUNDEBUCH_SECRET", "other-secret-".padEnd(40, "y"));
    resetSecretForTests();
    expect(await asMcp(t.access_token)).toBe(401);
    expect((await refresh(c, t.refresh_token)).status).toBe(400);
    expect(await connections((await oauth())!.auth, ann.userId)).toEqual([]);
    const fresh = await (await exchange(await code(ann))).json();
    expect(await asMcp(fresh.access_token)).toBe(200);
  });

  test("what the log says of a grant names nobody", async () => {
    await oauth(); // opened with this test's secret first
    const lines: string[] = [];
    const restore = logTo((l) => void lines.push(l));
    await code(ann);
    restore();
    expect(lines.map((l) => JSON.parse(l).msg)).toEqual(["authorization granted"]);
    expect(lines.join()).not.toMatch(/Ann|Claude/);
  });
});

describe("token refusals", () => {
  test.each<[string, Record<string, string>]>([
    ["a wrong code_verifier", { code_verifier: "x".repeat(43) }],
    ["a redirect_uri differing from the code's", { redirect_uri: `${CB}/` }],
    ["another resource", { resource: `${BASE}/other` }],
    ["the other resource we serve", { resource: API }],
  ])("%s", async (_, extra) => {
    const res = await exchange(await code(ann), extra);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.json()).not.toHaveProperty("access_token");
  });

  test("a code used twice, or after its time", async () => {
    const c = await code(ann);
    expect((await exchange(c)).status).toBe(200);
    expect((await exchange(c)).status).toBeGreaterThanOrEqual(400);
    const late = await code(ann);
    at(Date.now() + 601_000);
    expect((await exchange(late)).status).toBeGreaterThanOrEqual(400);
  });

  test("a refresh token is bound to its client", async () => {
    const t = await (await exchange(await code(ann))).json();
    const other = await (await register()).json();
    expect((await refresh({ id: other.client_id }, t.refresh_token)).status).toBe(400);
  });

  test("client_credentials gives no token", async () => {
    const { client_id } = await (await register()).json();
    const res = await token({ grant_type: "client_credentials", client_id });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("the authorize request", () => {
  test("a forged client or an unregistered redirect_uri never leads to the client", async () => {
    const client = await authorize({ client_id: "forged" });
    expect(client.page.origin).toBe(BASE);
    expect(await checkAuthorize(client.page.searchParams)).toEqual({ kind: "error", reason: "unknown_client" });
    const redirect = await authorize({ redirect_uri: `${CB}/` });
    expect(redirect.page.origin).toBe(BASE);
    expect(await checkAuthorize(redirect.page.searchParams)).toMatchObject({ kind: "error", reason: "bad_redirect_uri" });
  });

  test.each<[string, Record<string, string>]>([
    ["no PKCE", { code_challenge: "", code_challenge_method: "" }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["a foreign resource", { resource: "https://evil.example/mcp" }],
  ])("%s gets no page to sign in on", async (_, extra) => {
    const { page } = await authorize(extra);
    expect((await checkAuthorize(page.searchParams)).kind).toBe("error");
  });

  test("one that was changed, or is too old, is expired, and no grant comes of it", async () => {
    const a = await authorize();
    const changed = a.query.replace("state=a", "state=b");
    expect(changed).not.toBe(a.query);
    expect(await checkAuthorize(new URLSearchParams(changed))).toEqual({ kind: "error", reason: "expired" });
    expect(await grant(changed, ann.userId)).toBeNull();
    at(Date.now() + 11 * 60_000);
    expect(await checkAuthorize(a.page.searchParams)).toEqual({ kind: "error", reason: "expired" });
    expect(await grant(a.query, ann.userId)).toBeNull();
    expect(await checkAuthorize(new URLSearchParams())).toEqual({ kind: "error", reason: "expired" });
  });

  test("the page's own parameters don't break the signature", async () => {
    const a = await authorize();
    expect(await checkAuthorize(new URLSearchParams(`${a.query}&error=too_many_attempts&retry=3`))).toMatchObject({ kind: "page", query: a.query });
  });

  test("a client without a name is shown by its redirect host", async () => {
    const a = await authorize({}, { client_name: undefined });
    expect(await checkAuthorize(a.page.searchParams)).toMatchObject({ clientName: "claude.ai", redirectHost: "claude.ai" });
  });
});

describe("register", () => {
  test.each<[string, Record<string, unknown>]>([
    ["no redirect_uris", { redirect_uris: [] }],
    ["http on a public host", { redirect_uris: ["http://example.com/cb"] }],
    ["six URIs", { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://x.example/${i}`) }],
    ["a long URI", { redirect_uris: [`https://x.example/${"a".repeat(503)}`] }],
    ["a long client_name", { client_name: "x".repeat(101) }],
    ["a non-string client_name", { client_name: 1 }],
    ["a name with a bidi override", { client_name: "Cla‮ude" }],
  ])("%s is refused", async (_, body) => {
    expect((await register(body)).status).toBe(400);
  });
  test("not JSON, or too large", async () => {
    const post = (body: string) => authRoute(new Request(`${BASE}/api/auth/oauth2/register`, { method: "POST", body }));
    expect((await post("nope")).status).toBe(400);
    expect((await post("x".repeat(17 * 1024))).status).toBe(413);
  });
  test("loopback http is accepted", async () => {
    expect((await register({ redirect_uris: ["http://127.0.0.1:1234/cb"] })).status).toBe(201);
  });
});

test("only the OAuth server's own steps are served; they answer any origin, authorize doesn't", async () => {
  for (const p of ["get-session", "sign-up/email", "token", "oauth2/consent", "oauth2/get-clients", "list-sessions", "ok", "error"])
    expect((await authRoute(get(`/api/auth/${p}`))).status, p).toBe(404);
  expect((await authRoute(get("/api/auth/jwks"))).headers.get("access-control-allow-origin")).toBe("*");
  const preflight = (p: string) => authRoute(new Request(`${BASE}/api/auth/oauth2/${p}`, { method: "OPTIONS" }));
  expect((await preflight("token")).status).toBe(204);
  expect((await preflight("authorize")).status).toBe(404);
  expect(metadataPreflight().headers.get("access-control-allow-methods")).toBe("GET");
});

test("metadata documents", async () => {
  expect(await (await protectedResourceRoute()).json()).toEqual({
    resource: MCP,
    authorization_servers: [`${BASE}/api/auth`],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "offline_access"],
  });
  const server = await (await authServerRoute(get("/.well-known/oauth-authorization-server"))).json();
  expect(server).toMatchObject({
    issuer: `${BASE}/api/auth`,
    authorization_endpoint: `${BASE}/api/auth/oauth2/authorize`,
    token_endpoint: `${BASE}/api/auth/oauth2/token`,
    registration_endpoint: `${BASE}/api/auth/oauth2/register`,
    code_challenge_methods_supported: ["S256"],
  });
  expect(server).not.toHaveProperty("introspection_endpoint");
});

test("without PUBLIC_URL there is no OAuth server and no MCP endpoint", async () => {
  vi.stubEnv("PUBLIC_URL", "");
  expect((await protectedResourceRoute()).status).toBe(404);
  expect((await authServerRoute(get("/"))).status).toBe(404);
  expect((await register()).status).toBe(404);
  expect(await asMcp("x")).toBe(404);
  expect(await asApi("x")).toBeNull();
});
