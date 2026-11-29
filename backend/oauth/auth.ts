// The OAuth server MCP clients and scripts sign in through: Sesamcp's, in a Better Auth instance on a SQLite file of its own,
// DATA_DIR/auth.sqlite (ADR 0031). People aren't kept here: a Better Auth user is only a Freundebuch user's id, made when they first
// connect a client, and the sign-in stays authentik's (oidc/routes.ts). Nothing in the file signs a browser in.
import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { authenticateApi, DISABLED_PATHS, dropUnreadableKeys, endConnectionsBefore, oauthPlugins, type McpContext } from "sesamcp/mcp";
import { config } from "../core/config";
import { logger } from "../core/log";
import { secret } from "../core/secret";
import { processState } from "../core/state";
import type { Viewer } from "../core/types";
import { viewerById } from "../core/users";

const log = logger("oauth");

/**
 * How long a connected client lasts, in seconds: its connection ends this long after the sign-in that made it, so a connector doesn't need
 * a weekly sign-in like the browser's identity cookie (7 days).
 */
export const GRANT_TTL = 90 * 24 * 3600;

// The label keeps this key apart from any other use of the secret.
const authSecret = () => createHmac("sha256", secret()).update("freundebuch-better-auth").digest("base64url");

function connect(file: string) {
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("foreign_keys = ON");
  return d;
}

const build = (base: string, file: string, key: string) =>
  betterAuth({
    database: connect(file),
    basePath: "/api/auth",
    baseURL: base,
    secret: key,
    advanced: { ipAddress: { disableIpTracking: true } }, // never who connected from where
    telemetry: { enabled: false },
    disabledPaths: DISABLED_PATHS,
    onAPIError: { errorURL: `${base}/oauth/authorize` },
    logger: { level: "error" as const, log: (_level: string, message: string) => log.error(message) },
    plugins: [
      ...oauthPlugins({
        baseUrl: base,
        pages: { signIn: "/oauth/authorize", consent: "/oauth/authorize" },
        provider: {
          scopes: ["openid", "offline_access"],
          // A client that registers loopback redirects without saying it is native (Cursor, older Claude Code) is treated as native.
          clientRegistrationDefaultApplicationType: "infer",
          // The authorize page names the client before the sign-in, from the signed request (on the server; the route stays closed).
          allowPublicClientPrelogin: true,
          // A refresh token works once: no window in which a copied one gets a second answer.
          refreshTokenReuseInterval: 0,
        },
      }),
    ],
  });
export type Auth = ReturnType<typeof build>;
export type OAuth = { auth: Auth; base: string; context: McpContext };

/** A person as Sesamcp knows them: whoever still is a user here. */
const person = async (id: string) => ((await viewerById(id)) ? { id, email: id } : null);

async function open(base: string, file: string, key: string): Promise<OAuth> {
  mkdirSync(/*turbopackIgnore: true*/ config.dataDir(), { recursive: true });
  const auth = build(base, file, key);
  await (await getMigrations(auth.options)).runMigrations();
  // The secret changed: that ends every connection, not only the tokens its keys signed (it is the way to revoke everything).
  if (await dropUnreadableKeys(auth)) {
    await endConnectionsBefore(auth, new Date(8.64e15));
    log.warn("FREUNDEBUCH_SECRET changed; connected clients sign in again");
  }
  return {
    auth,
    base,
    context: { auth, signIn: { baseUrl: base }, person, tools: [], serverInfo: { name: "", version: "" }, instructions: "", log: () => {} },
  };
}

const state = processState("oauth", () => ({}) as { key?: string; open?: Promise<OAuth> });

/**
 * The OAuth server, opened and migrated; undefined without PUBLIC_URL: tokens name the address they are for, and one taken from a request's
 * Host would be whatever a client sent. One per process, opened again when what it is made from changes (tests).
 */
export function oauth(): Promise<OAuth> | undefined {
  const base = config.publicUrl();
  if (!base) return undefined;
  const file = join(config.dataDir(), "auth.sqlite");
  const key = authSecret();
  const k = JSON.stringify([base, file, key]);
  if (state.key !== k || !state.open) {
    state.key = k;
    const opening = open(base, file, key);
    state.open = opening;
    opening.catch(() => {
      if (state.open === opening) state.open = undefined; // tried again by the next caller
    });
  }
  return state.open;
}

/** Ends the connections whose sign-in is past its lifetime. */
export const endOld = (auth: Auth): Promise<void> => endConnectionsBefore(auth, new Date(Date.now() - GRANT_TTL * 1000));

/** The viewer of a request with an access token for /api/v1, or null. */
export async function viewerFromToken(req: Request): Promise<Viewer | null> {
  const o = await oauth();
  const who = o && (await authenticateApi(req, o.context));
  return who ? viewerById(who.person) : null;
}
