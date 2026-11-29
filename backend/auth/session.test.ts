import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetDbForTests, unchecked } from "../db/testing";
import { AuthError } from "../core/errors";
import { resetSecretForTests } from "../core/secret";
import { signInInvited } from "../testing/fixtures";
import { userFromOidc } from "../core/users";
import type { Viewer } from "../core/types";
import { IDENTITY_COOKIE, identityOk, logoutRoute, requireViewer, viewerFromCookie, viewerFromRequest } from "./session";
import { accessToken } from "../testing/oauth";
import { sign } from "./tokens";

const BASE = "http://localhost:3000";
const H = { host: "localhost:3000" };
let a: Viewer;
let b: Viewer;

beforeEach(async () => {
  vi.stubEnv("PUBLIC_URL", BASE);
  vi.stubEnv("FREUNDEBUCH_SECRET", "s".repeat(40));
  resetSecretForTests();
  await resetDbForTests();
  a = await userFromOidc({ sub: "a", name: "Alice" });
  b = await signInInvited(a, { sub: "b", name: "Bob" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetSecretForTests();
});

const req = (headers: Record<string, string> = {}, method = "GET") => new Request(`${BASE}/x`, { method, headers: { ...H, ...headers } });
const withCookie = (uid: string, extra: Record<string, string> = {}, method = "GET") =>
  req({ cookie: `other=1; ${IDENTITY_COOKIE}=${sign("identity", { uid })}`, ...extra }, method);
const bearer = (token: string) => req({ authorization: `Bearer ${token}` });

const MCP = `${BASE}/mcp`;
const API = `${BASE}/api/v1`;
const access = accessToken;

describe("viewerFromRequest", () => {
  test("on the API, the identity cookie for user A resolves to A's viewer, for B to B's", async () => {
    expect(await viewerFromRequest(withCookie(a.userId))).toEqual(a);
    expect(await viewerFromRequest(withCookie(b.userId))).toEqual(b);
  });

  test("it takes only an access token for the API", async () => {
    expect(await viewerFromRequest(bearer(await access(API, b.userId)))).toEqual(b);
    for (const aud of [MCP, `${BASE}/other`, "https://evil.example/api/v1", `${API}/`])
      expect(await viewerFromRequest(bearer(await access(aud, a.userId))), aud).toBeNull();
    const token = await access(API, b.userId);
    vi.stubEnv("PUBLIC_URL", "https://freundebuch.example");
    expect(await viewerFromRequest(bearer(token))).toBeNull();
  });

  test("without PUBLIC_URL no access token counts", async () => {
    const token = await access(API, a.userId);
    vi.stubEnv("PUBLIC_URL", "");
    expect(await viewerFromRequest(bearer(token))).toBeNull();
  });

  test("an access token for a uid whose user row is gone gives null; so does the cookie", async () => {
    const token = await access(API, a.userId);
    const d = unchecked();
    await d.deleteFrom("books").where("id", "=", a.bookId).execute(); // the book they made, and everything in it
    await d.deleteFrom("users").where("id", "=", a.userId).execute();
    expect(await viewerFromRequest(bearer(token))).toBeNull();
    expect(await viewerFromRequest(withCookie(a.userId))).toBeNull();
    expect(await viewerFromRequest(withCookie("never-existed"))).toBeNull();
  });

  test("a token or cookie signed under another secret is refused", async () => {
    const token = await access(API, a.userId);
    const cookie = withCookie(a.userId);
    vi.stubEnv("FREUNDEBUCH_SECRET", "z".repeat(40));
    resetSecretForTests();
    expect(await viewerFromRequest(bearer(token))).toBeNull();
    expect(await viewerFromRequest(cookie)).toBeNull();
  });

  test("the cookie's value is no bearer, and an access token no cookie", async () => {
    expect(await viewerFromRequest(bearer(sign("identity", { uid: a.userId })))).toBeNull();
    expect(await viewerFromRequest(req({ cookie: `${IDENTITY_COOKIE}=${await access(API, a.userId)}` }))).toBeNull();
  });

  test("an Authorization header decides alone: a bad bearer is not rescued by a good cookie", async () => {
    expect(await viewerFromRequest(withCookie(a.userId, { authorization: "Bearer nope" }))).toBeNull();
    expect(await viewerFromRequest(withCookie(a.userId, { authorization: "Basic eA==" }))).toBeNull();
  });

  test("the cookie counts on a POST only from this instance's own pages", async () => {
    expect(await viewerFromRequest(withCookie(a.userId, { origin: BASE }, "POST"))).toEqual(a);
    expect(await viewerFromRequest(withCookie(a.userId, { origin: "https://evil.example" }, "POST"))).toBeNull();
    expect(await viewerFromRequest(withCookie(a.userId, {}, "POST"))).toBeNull();
    expect(await viewerFromRequest(withCookie(a.userId, {}, "HEAD"))).toEqual(a);
  });

  test("nothing at all, or an expired cookie, is no viewer", async () => {
    expect(await viewerFromRequest(req())).toBeNull();
    const old = sign("identity", { uid: a.userId }, Date.now() - 604_801_000);
    expect(await viewerFromRequest(req({ cookie: `${IDENTITY_COOKIE}=${old}` }))).toBeNull();
  });
});

test("requireViewer returns the viewer or throws AuthError", async () => {
  expect(await requireViewer(withCookie(a.userId))).toEqual(a);
  expect(await requireViewer(bearer(await access(API, a.userId)))).toEqual(a);
  const e = await requireViewer(req()).catch((x) => x);
  expect(e).toBeInstanceOf(AuthError);
  expect(e.code).toBe("unauthorized");
});

test("viewerFromCookie: the cookie's value as pages read it, for a user that still exists", async () => {
  expect(await viewerFromCookie(sign("identity", { uid: a.userId }))).toEqual(a);
  expect(await viewerFromCookie(sign("identity", { uid: "never-existed" }))).toBeNull();
  expect(await viewerFromCookie(await access(API, a.userId))).toBeNull();
  expect(await viewerFromCookie("x.y")).toBeNull();
  expect(await viewerFromCookie(undefined)).toBeNull();
});

test("identityOk checks the cookie's signature and expiry only", () => {
  expect(identityOk(sign("identity", { uid: "anyone" }))).toBe(true);
  expect(identityOk(undefined)).toBe(false);
  expect(identityOk("x.y")).toBe(false);
  expect(identityOk(sign("oidc", { state: "s", nonce: "n", verifier: "v" }))).toBe(false);
});

test("logout clears the identity cookie and goes to /login", () => {
  const res = logoutRoute();
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/login");
  expect(res.headers.getSetCookie()).toEqual([`${IDENTITY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`]);
});
