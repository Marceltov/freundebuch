---
status: accepted
date: 2026-11-29
decision-makers: Marcel Bruckner
---

# The MCP endpoint and its OAuth server come from Sesamcp

## Context and Problem Statement

freundebuch carried an OAuth server of its own ([ADR 0003](0003-authentik-sign-in-and-own-oauth-server.md)) and its own MCP wiring. Every other app had a variant of both. All MCP code now lives in [Sesamcp](https://github.com/Marceltov/sesamcp), and the apps use it as a library. What of freundebuch moves, so that nobody loses an account, a book or their sign-in?

## Decision Outcome

Only the OAuth server and the MCP endpoint move. Users, books, invitations, the sign-in at authentik and the browser's `fb_identity` cookie stay as they are, down to the key that signs the cookie; `freundebuch.db` is not touched.

* **The OAuth server** is Sesamcp's, in a Better Auth instance on `DATA_DIR/auth.sqlite` (`backend/oauth/auth.ts`). Its users are only freundebuch user ids, made when someone first connects a client. Of its routes, only authorize, token, register, revoke and the public keys are served.
* **The sign-in at authentik is still the consent.** The authorize page shows the client's name and the host it returns to, and its one button posts the signed request, from this instance's own pages only. After the sign-in, a server-side session answers the consent step; it never reaches the browser.
* **Access tokens last 10 minutes** (were 1 hour) and are checked at every call: the user still exists and still has that connection. A refresh token works once, also across a restart, which ADR 0003's in-memory list didn't manage. A connection still ends 90 days after its sign-in.
* **A changed `FREUNDEBUCH_SECRET` still ends everything**: the cookies by their signature, the connections because the keys sealed with the old secret no longer open and all connections are deleted with them.
* **Tool results carry `guidance`** instead of `next` ([ADR 0010](0010-tool-results-tell-claude-what-to-do-next.md)), as in the other apps.
* **`PUBLIC_URL` is required for MCP and access tokens.** A token names the address it is for, and one derived from a request's Host is whatever the client sent. Without it, the web app works and `/mcp` answers 404.

This replaces ADR 0003's "own stateless OAuth server" and "nothing is stored"; the rest of it holds.

### Consequences

* Good, because the OAuth and MCP code is shared, tested once (Sesamcp's conformance suite) and fixed once.
* Good, because used codes and refresh tokens stay used after a restart, and a deleted user's clients stop at the next call.
* Bad, because every connected client signs in again once: the old tokens end.
* Bad, because a script must register for `/api/v1` (`resources`) before it can ask for a token for it.
* Bad, because there is a second file to back up. Losing it costs only the connections.

### Confirmation

`backend/testing/before-sesamcp.test.ts` opens a database the old code wrote (`db-before-sesamcp.sql`): accounts, books, every row and the browser's cookie survive, and an old access token is refused. `backend/oauth/` runs the whole flow. The production build was started on Node 22 and taken through registration to the authorize page; the sign-in at a real authentik and Claude's connector are checked by hand at the deploy.
