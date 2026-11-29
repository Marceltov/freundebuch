import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resetSecretForTests } from "../core/secret";
import { TTL, sign, verify } from "./tokens";

beforeEach(() => {
  process.env.FREUNDEBUCH_SECRET = "s".repeat(40);
  resetSecretForTests();
});
afterEach(() => {
  delete process.env.FREUNDEBUCH_SECRET;
  resetSecretForTests();
});

const NOW = 1_700_000_000_000;
const samples = {
  identity: { uid: "u1" },
  oidc: { state: "s", nonce: "n", verifier: "v", next: "/x", authorize: "client_id=c&sig=s" },
};
const kinds = Object.keys(samples) as (keyof typeof samples)[];

describe("sign/verify", () => {
  test.each(kinds)("round trip %s", (k) => {
    const out = verify(k, sign(k, samples[k] as never, NOW), NOW) as Record<string, unknown>;
    expect(out).toMatchObject(samples[k]);
    expect(out.exp).toBe(NOW / 1000 + TTL[k]);
  });

  test("wrong kind", () => expect(verify("identity", sign("oidc", samples.oidc, NOW), NOW)).toBeNull());

  test("expiry", () => {
    const t = sign("identity", samples.identity, NOW);
    const exp = NOW / 1000 + TTL.identity;
    expect(verify("identity", t, exp * 1000)).not.toBeNull();
    expect(verify("identity", t, exp * 1000 + 1)).toBeNull();
  });

  test("identity lasts 7 days, oidc 600 s", () => {
    expect(TTL.identity).toBe(7 * 24 * 3600);
    expect(TTL.oidc).toBe(600);
    for (const k of ["identity", "oidc"] as const) {
      const t = sign(k, samples[k] as never, NOW);
      expect(verify(k, t, NOW + TTL[k] * 1000)).not.toBeNull();
      expect(verify(k, t, NOW + TTL[k] * 1000 + 1)).toBeNull();
    }
  });

  test("a flipped character in payload or MAC is rejected", () => {
    const t = sign("identity", samples.identity, NOW);
    for (const i of [0, 5, t.length - 1, t.length - 5]) {
      const bad = t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
      expect(verify("identity", bad, NOW)).toBeNull();
    }
  });

  test("a token signed under another secret is refused; rotating the secret back accepts it again", () => {
    const t = sign("identity", samples.identity, NOW);
    process.env.FREUNDEBUCH_SECRET = "z".repeat(40);
    resetSecretForTests();
    expect(verify("identity", t, NOW)).toBeNull();
    expect(verify("identity", sign("identity", samples.identity, NOW), NOW)).not.toBeNull();
    process.env.FREUNDEBUCH_SECRET = "s".repeat(40);
    resetSecretForTests();
    expect(verify("identity", t, NOW)).not.toBeNull();
  });

  test("the key is HMAC(secret, freundebuch-oauth-v1), not the secret itself", async () => {
    const { createHmac } = await import("node:crypto");
    const t = sign("identity", samples.identity, NOW);
    const [body, sig] = t.split(".");
    const key = createHmac("sha256", "s".repeat(40)).update("freundebuch-oauth-v1").digest();
    expect(createHmac("sha256", key).update(body).digest("base64url")).toBe(sig);
    expect(createHmac("sha256", "s".repeat(40)).update(body).digest("base64url")).not.toBe(sig);
  });

  test.each(["", "a.b.c", ".", "a.", "!!!.???", "e30.e30", "%%%"])("garbage %j", (g) => expect(verify("identity", g, NOW)).toBeNull());
});
