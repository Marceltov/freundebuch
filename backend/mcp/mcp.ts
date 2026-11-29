// The MCP endpoint: POST /mcp, protocol 2026-07-28 only, the tools of tools.ts over the same domain functions the REST API uses. Every call
// carries the user's own access token, and every tool acts as that viewer: privacy is decided in the domain, never by Claude.
import type { ContentBlock } from "@modelcontextprotocol/server";
import { defineTool, mcpRoute as serve, refuse, type McpContext } from "sesamcp/mcp";
import { FreundebuchError } from "../core/errors";
import { logger } from "../core/log";
import { absoluteUrls } from "../core/urls";
import { viewerById } from "../core/users";
import { oauth, type OAuth } from "../oauth/auth";
import { TOOLS, type Attachment, type Tool } from "./tools";

const log = logger("mcp");

export const INSTRUCTIONS = `freundebuch remembers what is going on in the lives of the people the user knows. The user rambles about their life (meeting someone, what they think and feel); you file it with record, split into its parts: a conversation for each meeting, call or message, an experience for what they lived through that isn't a meeting (a concert, a festival, a trip, a lesson), a journal entry for what they think, feel or plan about their own life, and the facts and the rest that were learned. Before they meet someone, give them a briefing.
Pass the ramble verbatim as transcript, never a summary. What the user tells you about someone outside a conversation (a birthday, a fact, a gift idea) goes to remember.
Before recording, look for sensitive content: health, disability, temperament and other touchy traits, relationship trouble, money, anything said in confidence or "between us". If you find any, ask the user whether it should be private. Default to shared otherwise. When only part is sensitive, mark only those items private and keep that part out of the summary.
The user may keep several books: a shared one, one of their own for work, and so on; books never see into each other. A call that files something new (record) names its book; one about something that exists runs in that thing's book; reading spans every book, grouped by book. Pick the book from what was said, say which you used, and ask when unsure. The same name in two books is two people: ask which one is meant.
Resolve every person with find_person first. When more than one candidate fits, or a new name resembles an existing person, ask the user which one; never guess and never create a duplicate.
The same name in two of the user's books is two people until the user says they are one: when a result says to, ask, and link them (people link) or keep the answer (people not_same). A linked person is one entry with parts, one per book, and one briefing of all of them.
Every tool result carries guidance: what to do now, worked out from what the call did (read back what was filed, tell the user a situation's day, ask about a nudging situation, offer an interval). Follow it before you answer.
Every person, conversation and item comes with a url to it in the web app; give the user the link whenever they may want to look at something there.
Prefer an existing group, by name or other name, over a new one; when none fits, ask before creating one.
Who someone is to us, the book's writers ("our landlady", "my colleague") is a relationship to "us" or "me", never a fact; say in words what each end is (label, inverse), in the user's language and in each one's gender. What is going on and will end is a situation with a checkAfter. What someone needs (plan around it) or how they are is a trait: a fact of kind need or personality. News about a situation needs a new checkAfter: suggest one and agree it with the user before filing.
Files the user shared into freundebuch wait in inbox: work them through with the user and file each with record and its fileIds; only their transcripts are kept. A file pasted into this conversation (a screenshot, a photo, a PDF) reaches you but no tool: write out what it shows into the transcript you file, its text word for word, as evidence; freundebuch keeps only that text anyway.
Journal entries are the user's own: private unless they say to share one. When they ask how they have been, or what has been on their mind, read the journal and interpret it: themes, changes over time, how people and events tie in, quoting entries by date. Reflect patterns back; never diagnose or give health advice, and on heavy themes point gently to real help.
An experience has a kind in words, in the user's language: look at the kinds and series already in use (experiences) and reuse them, so a concert stays "Konzert". A session of something recurring (a course, a weekly training) belongs to a series: reuse an existing one; start a new one only when the user speaks of it as recurring, and ask first. A place is reused by its name or another name (places); when two fit or a new name is close to one, ask. A conversation at an experience (the talk with Anna at the festival) links to it with at.`;

// A file as MCP content: an image the client shows its model, else an embedded resource (text as text, a PDF as a blob).
function attachment(f: Attachment): ContentBlock {
  const data = Buffer.from(f.bytes).toString("base64");
  if (f.type.startsWith("image/")) return { type: "image" as const, data, mimeType: f.type };
  const uri = `freundebuch:file/${f.id}`;
  return f.type === "text/plain"
    ? { type: "resource" as const, resource: { uri, mimeType: f.type, text: new TextDecoder().decode(f.bytes) } }
    : { type: "resource" as const, resource: { uri, mimeType: f.type, blob: data } };
}

/**
 * A tool as Sesamcp serves it. `run` has put the result through the tool's output schema, which drops every field it doesn't name: what
 * leaves is only what was declared, its links made absolute. FreundebuchErrors are refusals the model can read; anything else (a database
 * error would leak a table or a value) is logged here and the client only gets "internal error".
 */
const served = (t: Tool) =>
  defineTool({
    name: t.name,
    description: t.description,
    input: t.input,
    output: t.output.omit({ guidance: true }),
    annotations: t.annotations,
    async handle(args, who) {
      try {
        const v = await viewerById(who.person);
        if (!v) return refuse("This person is no longer a user here.");
        return absoluteUrls(who.base, await t.run(v, args)) as Record<string, unknown> & { guidance: string[] };
      } catch (e) {
        if (e instanceof FreundebuchError) return refuse(e.message);
        log.error({ err: e }, "tool failed");
        throw e;
      }
    },
    ...(t.attach && {
      content: async (result, who) => {
        const v = await viewerById(who.person);
        return v ? (await t.attach!(v, result)).map(attachment) : [];
      },
    }),
  });

// One context per OAuth server (Sesamcp keeps its handler by the context).
const contexts = new WeakMap<OAuth, McpContext>();
function contextOf(o: OAuth): McpContext {
  let c = contexts.get(o);
  if (!c) {
    c = {
      ...o.context,
      tools: TOOLS.map(served),
      serverInfo: { name: "freundebuch", version: "1.0.0" },
      instructions: INSTRUCTIONS,
      log: () => {}, // `served` has logged it, without what Sesamcp's line would say
      // A 30-minute ramble is about 40,000 characters, and the transcript holds at most 200,000.
      maxBytes: 2 * 1024 * 1024,
    };
    contexts.set(o, c);
  }
  return c;
}

/** POST /mcp: only with an access token for /mcp, of a person who still is a user and a client they still allow. 404 without PUBLIC_URL. */
export async function mcpRoute(req: Request): Promise<Response> {
  const o = await oauth();
  return o ? serve(req, contextOf(o)) : new Response("set PUBLIC_URL to use the MCP endpoint", { status: 404 });
}
