// A freundebuch.db from before Sesamcp (ADR 0031; db-before-sesamcp.sql, written by that code): nobody loses their account, their books,
// what is in them or their sign-in in the browser. A connected client signs in again.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, test, vi } from "vitest";
import { viewerFromCookie } from "../auth/session";
import { resetSecretForTests } from "../core/secret";
import { userFromOidc, viewerById } from "../core/users";
import { closeDatabaseForTests, openDatabase } from "../db";
import { mcpRoute } from "../mcp/mcp";
import { toolByName } from "../mcp/tools";

afterEach(async () => {
  await closeDatabaseForTests();
  vi.unstubAllEnvs();
  resetSecretForTests();
});

test("accounts, books, their content and the browser's sign-in survive the move to Sesamcp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "freundebuch-before-"));
  const file = join(dir, "freundebuch.db");
  const sql = readFileSync(join(import.meta.dirname, "db-before-sesamcp.sql"), "utf8");
  const was = JSON.parse(/^-- account (.*)$/m.exec(sql)![1]);
  const raw = new Database(file);
  raw.pragma("foreign_keys = OFF");
  raw.exec(`BEGIN;\n${sql}COMMIT;`); // one write to the disk, not one per row
  const tables = (raw.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as { name: string }[]).map(
    (t) => t.name,
  );
  const rows = () => {
    const d = new Database(file, { readonly: true });
    const all = Object.fromEntries(tables.map((t) => [t, d.prepare(`select * from "${t}"`).all()]));
    d.close();
    return all;
  };
  raw.close();
  const before = rows();
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("PUBLIC_URL", "http://localhost:3000");
  vi.stubEnv("FREUNDEBUCH_SECRET", "s".repeat(40));
  resetSecretForTests();

  await openDatabase(file);
  expect(await viewerById(was.a.userId)).toEqual(was.a);
  expect(await viewerById(was.b.userId)).toEqual(was.b);
  expect(await viewerFromCookie(was.cookie)).toEqual(was.a);
  const mcp = await mcpRoute(new Request("http://localhost:3000/mcp", { method: "POST", headers: { authorization: `Bearer ${was.access}` }, body: "{}" }));
  expect(mcp.status).toBe(401);
  expect(rows()).toEqual(before);

  // The next sign-in at authentik finds the same account, and the book is there.
  expect(await userFromOidc({ sub: "a", name: "Alice" })).toEqual(was.a);
  const found = JSON.stringify(await toolByName("find_person")!.run(was.a, { name: "Anna" }));
  expect(found).toContain(was.anna);
});
