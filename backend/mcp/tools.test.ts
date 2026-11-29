import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SITUATION_DAYS } from "../conversations/conversations";
import { fileContent, shareFile } from "../conversations/files";
import { addDays, today } from "../people/dates";
import { unchecked } from "../db/testing";
import { seed, seedWorkBook, type Seed } from "../testing/fixtures";
import { record, remember } from "../conversations/conversations";
import { addFollowUp, openFollowUps } from "../reading/followups";
import { inBookOf } from "../people/books";
import { scope } from "../db/scope";
import { asRamble } from "../testing/fixtures";
import { TOOLS, toolByName } from "./tools";

let s: Seed;

beforeEach(async () => {
  s = await seed();
});

test("one table holds every tool the MCP endpoint offers", () => {
  expect(TOOLS.map((t) => t.name).sort()).toEqual([
    "birthday_message",
    "books",
    "briefing",
    "calendar_feed",
    "cards",
    "correct",
    "experiences",
    "find_person",
    "get_transcript",
    "groups",
    "inbox",
    "journal",
    "move",
    "people",
    "places",
    "record",
    "relate",
    "remember",
    "search",
    "set_interval",
    "traits",
    "whats_due",
  ]);
});

test("a tool runs as the viewer and answers with paths, not absolute urls", async () => {
  const r = (await run(s.a, "find_person", { name: "Anna" })) as { people: { url: string }[] };
  expect(r.people[0].url).toBe(`/p/${s.anna}`);
  expect(toolByName("nope")).toBeUndefined();
});

test("the descriptions tell Claude to file roles in words, to agree a situation's new day, and gender only when said", () => {
  const all = (name: string) => JSON.stringify([toolByName(name)!.description, toolByName(name)!.input.toJSONSchema()]);
  for (const name of ["relate", "record", "correct"])
    for (const word of ["Vermieterin", "inverse", '\\"us\\"']) expect(all(name), `${name} ${word}`).toContain(word);
  for (const name of ["remember", "record"])
    for (const word of ["situation", "checkAfter", "agree it with the user"]) expect(all(name), `${name} ${word}`).toContain(word);
  for (const name of ["correct", "record", "remember"]) expect(all(name), name).toContain("never from the name");
  expect(all("correct")).toContain("relabel");
  expect(toolByName("briefing")!.description).toContain("roles");
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests read tool results by shape, which the output schemas check
type Json = any;
// A tool that reads every book answers grouped by book, and every other one names its book; for a viewer with one book, the
// tests read the one group, without the book.
const run = async (v: Seed["a"], name: string, args: object): Promise<Json> => {
  const r = await toolByName(name)!.run(v, args);
  const books = r.books as Json[] | undefined;
  if (v.books.length > 1) return r;
  const { book, ...rest } = books?.length === 1 ? { ...books[0], guidance: r.guidance } : r; // eslint-disable-line @typescript-eslint/no-unused-vars
  return rest;
};
const factId = async (text: string) => (await unchecked().selectFrom("facts").select("id").where("text", "=", text).executeTakeFirstOrThrow()).id;
const SIX_WEEKS = () => addDays(today(), SITUATION_DAYS);
const lunch = (over: object = {}) => ({
  date: "2026-10-22",
  kind: "in_person",
  summary: "Lunch with Anna.",
  transcript: "Lunch with Anna.",
  visibility: "shared",
  people: [{ id: s.anna, present: true }],
  ...over,
});

describe("guidance: what Claude does after a call", () => {
  test("every tool's output declares guidance", () => {
    for (const t of TOOLS) expect(t.output.shape, t.name).toHaveProperty("guidance");
  });

  test("record returns what it filed, and next reads it back with each situation's day and what was already there", async () => {
    const r = await run(
      s.a,
      "record",
      asRamble(
        lunch({
          people: [
            { id: s.anna, present: true },
            { id: s.tom, present: false },
            { name: "Marina", present: false },
          ],
          facts: [
            { person: 0, text: "sucht ein Auto", category: "other", kind: "situation" },
            { person: 0, text: "zieht nach Köln", category: "home", kind: "situation", checkAfter: "2027-02-01" },
            { person: 0, text: "spielt Cello", category: "hobby" },
          ],
          promises: [{ person: 0, text: "send the playlist", byMe: true }],
          relationships: [
            { from: 0, to: 1, label: "Partner:in", inverse: "Partner:in" },
            { from: 2, to: "us", label: "Vermieterin", inverse: "Mieter:in" },
          ],
        }),
      ),
    );
    const c = `/c/${r.conversations[0].id}`;
    const auto = await factId("sucht ein Auto");
    expect(r.filed.facts).toEqual([
      {
        id: auto,
        personId: s.anna,
        name: "Anna",
        text: "sucht ein Auto",
        kind: "situation",
        checkAfter: SIX_WEEKS(),
        defaultCheckAfter: true,
        supersedes: null,
        visibility: "shared",
        url: `${c}#facts-${auto}`,
      },
      expect.objectContaining({ text: "zieht nach Köln", checkAfter: "2027-02-01", defaultCheckAfter: false }),
      expect.objectContaining({ text: "spielt Cello", kind: "lasting", checkAfter: null, defaultCheckAfter: false }),
    ]);
    expect(r.filed.promises).toEqual([
      expect.objectContaining({
        personId: s.anna,
        name: "Anna",
        text: "send the playlist",
        byMe: true,
        due: null,
        url: expect.stringMatching(`^${c}#promises-`),
      }),
    ]);
    const marina = r.people.find((p: Json) => p.name === "Marina");
    expect(marina.created).toBe(true);
    // Anna ↔ Tom was there already (A's own, private); Marina's role to us is new, one row each.
    expect(r.filed.relationships).toEqual([
      expect.objectContaining({
        fromName: "Anna",
        toName: "Tom",
        label: "Partner:in",
        inverse: "Partner:in",
        created: false,
        url: `/p/${s.anna}#relationships-${r.filed.relationships[0].id}`,
      }),
      expect.objectContaining({ fromName: "Marina", toName: "Alice", label: "Vermieterin", created: true }),
      expect.objectContaining({ fromName: "Marina", toName: "Bob", label: "Vermieterin", created: true }),
    ]);
    expect(r.guidance).toEqual([
      "Read back in one or two sentences what you filed, part by part, with the day (2026-10-22) and the links.",
      "Marina is new in the book: say so in the read-back.",
      `Anna's situation "sucht ein Auto" nudges on ${SIX_WEEKS()}, a default because you gave no checkAfter: tell the user, and change it with correct (edit, table facts, patch { checkAfter }) if they want another day.`,
      'Anna\'s situation "zieht nach Köln" nudges on 2027-02-01: tell the user that day.',
      `Anna is already Partner:in of Tom (relationship ${r.filed.relationships[0].id}): it was kept as it was, nothing new was filed.`,
    ]);
  });

  test("remember returns its items with their links and each situation's day", async () => {
    const r = await run(s.a, "remember", {
      visibility: "shared",
      facts: [{ person: s.lena, text: "sucht einen Hund", category: "hobby", kind: "situation" }],
      dates: [{ person: s.lena, kind: "birthday", date: "--03-02", yearly: true }],
    });
    const hund = await factId("sucht einen Hund");
    expect(r.filed.facts).toEqual([
      expect.objectContaining({ id: hund, name: "Lena", checkAfter: SIX_WEEKS(), defaultCheckAfter: true, url: `/p/${s.lena}#facts-${hund}` }),
    ]);
    expect(r.filed.dates).toEqual([
      expect.objectContaining({ personId: s.lena, kind: "birthday", date: "--03-02", url: expect.stringMatching(`^/p/${s.lena}#dates-`) }),
    ]);
    expect(r.guidance).toEqual([
      `Lena's situation "sucht einen Hund" nudges on ${SIX_WEEKS()}, a default because you gave no checkAfter: tell the user, and change it with correct (edit, table facts, patch { checkAfter }) if they want another day.`,
    ]);
  });

  test("relate says whether the relationship was new, and who was in the group already", async () => {
    const args = { kind: "relationship", from: s.lena, to: s.anna, label: "Kollegin", inverse: "Kollegin", visibility: "shared" };
    const first = await run(s.a, "relate", args);
    expect(first.relationships).toEqual([expect.objectContaining({ id: first.id, fromName: "Lena", toName: "Anna", created: true })]);
    expect(first.guidance).toEqual([]);
    const again = await run(s.a, "relate", { ...args, from: s.anna, to: s.lena, label: "Kolleg:in", inverse: "Kolleg:in" });
    expect(again.relationships).toEqual([expect.objectContaining({ id: first.id, label: "Kollegin", created: false })]);
    expect(again.guidance).toEqual([`Lena is already Kollegin of Anna (relationship ${first.id}): it was kept as it was, nothing new was filed.`]);
    await run(s.a, "relate", { kind: "group", name: "Uni", members: [s.anna], visibility: "shared" });
    const group = await run(s.a, "relate", { kind: "group", name: "Uni", members: [s.anna, s.lena], visibility: "shared" });
    expect(group).toMatchObject({ added: 1, already: 1 });
    expect(group.guidance).toEqual(["1 of them was in Uni already; nothing changed for them."]);
  });

  test("correct: an outdated situation asks for the outcome; a fact made a situation gets its day", async () => {
    await run(s.a, "remember", {
      visibility: "shared",
      facts: [{ person: s.anna, text: "sucht ein Auto", category: "other", kind: "situation", checkAfter: "2026-11-15" }],
    });
    const auto = await factId("sucht ein Auto");
    const out = await run(s.a, "correct", { action: "outdated", id: auto });
    expect(out).toMatchObject({ corrected: true, fact: { id: auto, personId: s.anna, name: "Anna", kind: "situation", status: "outdated" } });
    expect(out.guidance).toEqual([
      'Anna\'s situation "sucht ein Auto" is outdated. When the user has told how it ended, file the outcome as a lasting fact with remember, if it is worth keeping.',
    ]);
    const job = await factId("new job");
    const edit = await run(s.a, "correct", { action: "edit", table: "facts", id: job, patch: { kind: "situation" } });
    expect(edit.fact).toMatchObject({ id: job, kind: "situation", checkAfter: SIX_WEEKS(), defaultCheckAfter: true, status: "current" });
    expect(edit.guidance).toEqual([
      `Anna's situation "new job" nudges on ${SIX_WEEKS()}, a default because you gave no checkAfter: tell the user, and change it with correct (edit, table facts, patch { checkAfter }) if they want another day.`,
    ]);
    expect((await run(s.a, "correct", { action: "rename", id: s.lena, name: "Lena M." })).guidance).toEqual([]);
  });

  test("correct: a fact made a trait says where it now shows", async () => {
    const hiking = await factId("likes hiking");
    const edit = await run(s.a, "correct", { action: "edit", table: "facts", id: hiking, patch: { kind: "personality" } });
    expect(edit.fact).toMatchObject({ id: hiking, kind: "personality", checkAfter: null });
    expect(edit.guidance).toEqual([`"likes hiking" now shows under Anna's traits, as personality: how the person is.`]);
    const need = await run(s.a, "correct", { action: "edit", table: "facts", id: hiking, patch: { kind: "need" } });
    expect(need.guidance).toEqual([`"likes hiking" now shows under Anna's traits, as a need: something to plan around.`]);
  });

  test("correct merge says what moved; gender says which word to put in it", async () => {
    const merge = await run(s.a, "correct", { action: "merge", id: s.anna, drop: s.tom });
    // Tom's birthday (A's private) moved; the Anna ↔ Tom relationship became one with herself and went.
    expect(merge.moved).toEqual({ facts: 0, promises: 0, dates: 1, exchanges: 0, relationships: 0, conversations: 0, groups: 0 });
    expect(merge.guidance).toEqual([
      `Merged Tom into Anna: 1 date moved, and "Tom" now finds Anna. Look over Anna's briefing for anything doubled and fix it with correct.`,
    ]);
    await run(s.a, "relate", { kind: "relationship", from: s.lena, to: "me", label: "Nachbar:in", inverse: "Nachbar:in", visibility: "shared" });
    const gender = await run(s.a, "correct", { action: "gender", id: s.lena, gender: "female" });
    const id = gender.relabel[0].id;
    expect(gender.guidance).toEqual([
      `Put Lena's word in "Lena is Nachbar:in of Alice" in her new gender: correct (edit, table relationships, id ${id}, patch { label }).`,
    ]);
  });

  test("looks set the avatar and tell Claude to hand over the person's page; null clears it", async () => {
    const look = {
      face: "oval",
      skin: "light",
      hair: "curly",
      hairColor: "brown",
      glasses: "round",
      beard: "full",
      description: "kurze Locken, Brille, Vollbart",
    };
    const r = await run(s.a, "remember", { visibility: "shared", looks: [{ person: s.lena, look }] });
    expect(r.counts.looks).toBe(1);
    expect(r.guidance).toEqual([
      "Say in a few words which parts you chose for Lena's avatar, and give the link to their page (in people) so the user can check it and change a part there.",
    ]);
    expect((await run(s.b, "briefing", { personId: s.lena })).person.look).toEqual(look);
    const cleared = await run(s.a, "remember", { visibility: "shared", looks: [{ person: s.lena, look: null }] });
    expect(cleared.guidance).toEqual(["Lena's avatar is cleared: their initials show again."]);
    expect((await run(s.a, "briefing", { personId: s.lena })).person.look).toBeNull();
  });

  test("search answers from the hits, or tries another word when nothing matched", async () => {
    const r = await run(s.a, "search", { query: "hiking" });
    expect(r.hits.map((h: { kind: string }) => h.kind).sort()).toEqual(["fact", "transcript"]);
    expect(r.guidance[0]).toMatch(/^Answer from the hits/);
    const none = await run(s.b, "search", { query: "divorce" });
    expect(none.hits).toEqual([]);
    expect(none.guidance).toEqual([
      `Nothing holds "divorce": say so, and try once with another word or a shorter one (a stem: "Spiegel" for "Spiegeln") before giving up.`,
    ]);
  });

  test("genders for both ends list their relationship once, with a line for each end's word", async () => {
    const { id } = await run(s.a, "relate", { kind: "relationship", from: s.anna, to: s.lena, label: "Elternteil", inverse: "Kind", visibility: "shared" });
    const r = await run(s.a, "remember", {
      visibility: "shared",
      genders: [
        { person: s.anna, gender: "female" },
        { person: s.lena, gender: "female" },
      ],
    });
    // The seed's other neutral words of theirs come too, but each relationship once.
    const ids = r.relabel.map((x: { id: string }) => x.id);
    expect(ids.filter((x: string) => x === id)).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
    const lines = r.guidance.filter((l: string) => l.includes(id));
    expect(lines).toHaveLength(2);
    expect(lines.join(" ")).toMatch(/Anna's word.*patch \{ label \}.*Lena's word.*patch \{ inverse \}/);
  });

  test("remember with a gender says which word to put in it, like correct gender", async () => {
    await run(s.a, "relate", { kind: "relationship", from: s.lena, to: "me", label: "Nachbar:in", inverse: "Nachbar:in", visibility: "shared" });
    const r = await run(s.a, "remember", { visibility: "shared", genders: [{ person: s.lena, gender: "female" }] });
    const id = r.relabel[0].id;
    expect(r.relabel).toEqual([{ id, fromId: s.lena, fromName: "Lena", toId: s.a.personId, toName: "Alice", label: "Nachbar:in", inverse: "Nachbar:in" }]);
    expect(r.guidance).toEqual([
      `Put Lena's word in "Lena is Nachbar:in of Alice" in her new gender: correct (edit, table relationships, id ${id}, patch { label }).`,
    ]);
    // The same gender again asks for nothing.
    expect((await run(s.a, "remember", { visibility: "shared", genders: [{ person: s.lena, gender: "female" }] })).guidance).toEqual([]);
    // B may edit A's shared one too, so B is told the same; a private one of A's would never show.
    const fresh = async () => {
      await run(s.b, "correct", { action: "gender", id: s.lena, gender: null });
      return (await run(s.b, "remember", { visibility: "shared", genders: [{ person: s.lena, gender: "female" }] })).guidance;
    };
    expect(await fresh()).toEqual(r.guidance);
    await run(s.a, "correct", { action: "visibility", table: "relationships", id, visibility: "private" });
    expect(await fresh()).toEqual([]);
  });

  test("people lists everyone but the user, by name, each with their groups", async () => {
    await run(s.a, "relate", { kind: "group", name: "Laufgruppe", members: [s.anna, s.tom], visibility: "shared" });
    const all = await run(s.a, "people", {});
    const names = all.people.map((p: Json) => p.name);
    expect(names).toEqual(["Anna", "Bob", "Lena", "Tom"]);
    expect(all.people.find((p: Json) => p.name === "Anna")).toMatchObject({ id: s.anna, groups: ["Laufgruppe"], url: expect.stringMatching(`/p/${s.anna}$`) });
    // The partner is in the book's writers group, named after the book, like anyone in a group.
    expect(all.people.find((p: Json) => p.name === "Bob")).toMatchObject({ id: s.b.personId, groups: ["Unser Buch"] });
    expect(all.guidance).toEqual([]);
  });

  test("people without a group lists only those in none, and offers to sort them in", async () => {
    await run(s.a, "relate", { kind: "group", name: "Laufgruppe", members: [s.anna, s.tom], visibility: "shared" });
    const none = await run(s.a, "people", { withoutGroup: true });
    expect(none.people.map((p: Json) => p.name)).toEqual(["Lena"]);
    expect(none.guidance).toEqual(["Offer to put Lena in a group with relate (kind group); reuse one that fits (groups)."]);
    await run(s.a, "relate", { kind: "group", name: "Laufgruppe", members: [s.lena], visibility: "shared" });
    expect(await run(s.a, "people", { withoutGroup: true })).toMatchObject({ people: [], guidance: [] });
  });

  test("find_person asks which one, or whether someone is new", async () => {
    expect((await run(s.a, "find_person", { name: "Anna" })).guidance).toEqual([]);
    const none = await run(s.a, "find_person", { name: "Zoe" });
    expect(none.guidance).toEqual([
      'No one in the book is called "Zoe". Ask the user whether this is someone new; if so, file them as a new person with record.',
    ]);
    await run(s.a, "record", asRamble(lunch({ people: [{ name: "Anna", present: true, confirmedNew: true }] })));
    const two = await run(s.a, "find_person", { name: "anna" });
    const [first, other] = two.people.map((p: Json) => p.id);
    expect(first).toBe(s.anna);
    // The context tells them apart, from what A may see.
    expect(two.guidance).toEqual([
      `2 people match "anna": Anna (id ${first}; Partner:in of Tom, last seen 2026-10-20), Anna (id ${other}; last seen 2026-10-22). Ask the user which one they mean; never guess.`,
    ]);
  });

  test("briefing leads with the role, asks about nudging situations first and offers the suggested interval", async () => {
    await run(s.a, "relate", { kind: "relationship", from: s.anna, to: "us", label: "Vermieterin", inverse: "Mieter:in", visibility: "shared" });
    await run(s.a, "remember", {
      visibility: "shared",
      facts: [{ person: s.anna, text: "sucht ein Auto", category: "other", kind: "situation", checkAfter: "2026-10-01" }],
    });
    for (const date of ["2026-10-06", "2026-09-22"]) await run(s.a, "record", asRamble(lunch({ date })));
    const b = await run(s.a, "briefing", { personId: s.anna });
    expect(b.suggestedInterval).toBe(14);
    expect(b.guidance).toEqual([
      "Lead with who Anna is to us: Vermieterin of you both.",
      'Ask about "sucht ein Auto" first: its day to ask, 2026-10-01, has come. When the user tells how it went, mark it outdated with correct; news instead supersedes it, with a new checkAfter agreed with the user.',
      "Offer to check in with Anna every 14 days; save it with set_interval once the user agrees.",
    ]);
  });

  test("briefing names what the person needs, right after the role", async () => {
    await run(s.a, "relate", { kind: "relationship", from: s.anna, to: "us", label: "Vermieterin", inverse: "Mieter:in", visibility: "shared" });
    await run(s.a, "remember", {
      visibility: "shared",
      facts: [
        { person: s.anna, text: "vegetarian", category: "health", kind: "need" },
        { person: s.anna, text: "nut allergy", category: "health", kind: "need" },
        { person: s.anna, text: "shy in big groups", category: "other", kind: "personality" },
      ],
    });
    const b = await run(s.a, "briefing", { personId: s.anna });
    expect(b.traits.needs.map((f: { text: string }) => f.text)).toEqual(["vegetarian", "nut allergy"]);
    expect(b.guidance.slice(0, 2)).toEqual(["Lead with who Anna is to us: Vermieterin of you both.", "Keep in mind what Anna needs: vegetarian; nut allergy."]);
  });

  test("traits lists people and groups once each and names the needs to keep in mind", async () => {
    const g = await run(s.a, "relate", { kind: "group", name: "Laufgruppe", members: [s.tom, s.anna], visibility: "shared" });
    expect((await run(s.a, "traits", { groups: [g.id] })).guidance).toEqual([]);
    await run(s.a, "remember", { visibility: "shared", facts: [{ person: s.anna, text: "vegetarian", category: "health", kind: "need" }] });
    const r = await run(s.a, "traits", { people: [s.lena], groups: [g.id] });
    expect(r.people.map((p: { name: string }) => p.name)).toEqual(["Lena", "Anna", "Tom"]);
    expect(r.people[1].url).toMatch(new RegExp(`/p/${s.anna}$`));
    expect(r.guidance).toEqual(["Keep these needs in mind for the plan: Anna: vegetarian."]);
  });

  test("whats_due suggests asking about the due situations", async () => {
    await run(s.a, "remember", {
      visibility: "shared",
      facts: [{ person: s.lena, text: "sucht einen Hund", category: "hobby", kind: "situation", checkAfter: "2026-10-01" }],
    });
    const due = await run(s.a, "whats_due", {});
    expect(due.guidance).toEqual(['Suggest asking Lena about "sucht einen Hund": its day to ask, 2026-10-01, has come.']);
  });

  test("whats_due lists a follow-up and its next line", async () => {
    const id = await addFollowUp(s.a, { kind: "overdue", personId: s.anna, day: "2026-10-30" });
    const due = await run(s.a, "whats_due", {});
    expect(due.followUps).toEqual([
      expect.objectContaining({ id, kind: "overdue", personId: s.anna, name: "Anna", day: "2026-10-30", book: expect.objectContaining({ id: s.a.bookId }) }),
    ]);
    expect(due.guidance).toContain(
      `The user checked in with Anna on 2026-10-30 (ticked in Todoist). Ask how it went and file it with record; if nothing is worth noting, correct contact (id ${id}).`,
    );
  });

  test("the partner's whats_due has no follow-ups and no hint of one", async () => {
    const id = await addFollowUp(s.a, { kind: "overdue", personId: s.anna, day: "2026-10-30" });
    const due = await run(s.b, "whats_due", {});
    expect(due.followUps).toEqual([]);
    expect(JSON.stringify(due)).not.toContain(id);
    expect(JSON.stringify(due.guidance)).not.toContain("Todoist");
    expect(JSON.stringify(await run(s.b, "briefing", { personId: s.anna }))).not.toContain("Todoist");
  });

  test("correct contact closes it", async () => {
    const id = await addFollowUp(s.a, { kind: "overdue", personId: s.anna, day: "2026-10-30" });
    expect(await run(s.a, "correct", { action: "contact", id })).toMatchObject({ corrected: true });
    expect((await run(s.a, "whats_due", {})).followUps).toEqual([]);
    expect(await openFollowUps(s.a)).toEqual([]);
    expect(toolByName("correct")!.description).toBeDefined();
  });

  test("briefing next leads with the follow-up", async () => {
    const id = await addFollowUp(s.a, { kind: "overdue", personId: s.anna, day: "2026-10-30" });
    const b = await run(s.a, "briefing", { personId: s.anna });
    expect(b.guidance[0]).toBe(
      `The user checked in with Anna on 2026-10-30 (ticked in Todoist). Ask how it went and file it with record; if nothing is worth noting, correct contact (id ${id}).`,
    );
  });

  test("record's next asks about the follow-ups still open about the people it filed, not those it resolved", async () => {
    const house = (
      await run(s.a, "remember", {
        visibility: "shared",
        facts: [{ person: s.anna, text: "sucht ein Haus", category: "home", kind: "situation", checkAfter: "2026-10-01" }],
      })
    ).filed.facts[0].id;
    const situation = await addFollowUp(s.a, { kind: "situation", personId: s.anna, factId: house, day: "2026-10-21" });
    const overdue = await addFollowUp(s.a, { kind: "overdue", personId: s.anna, day: "2026-10-21" });
    const r = await run(s.a, "record", asRamble(lunch()));
    expect(r.guidance).toContain(
      `The user asked Anna about "sucht ein Haus" on 2026-10-21. Ask how it went: news is filed with record and supersedes the situation with a new checkAfter agreed with the user; if it ended, mark it outdated with correct; if nothing came up, suggest a new checkAfter, agree it, set it with correct edit and then correct contact (id ${situation}).`,
    );
    // The lunch on the 22nd is newer than the last seen the overdue task was made from: that one is resolved.
    expect(JSON.stringify(r.guidance)).not.toContain(overdue);
    // The partner's record about Anna never carries A's follow-ups.
    const b = await run(s.b, "record", asRamble(lunch({ date: "2026-10-23", summary: "Bob's lunch.", transcript: "Bob's lunch." })));
    expect(JSON.stringify(b.guidance)).not.toContain(situation);
    expect(JSON.stringify(b.guidance)).not.toContain("Todoist");
  });

  test("experiences of a series asks about its open session follow-up", async () => {
    const r = await record(s.a, {
      date: "2026-09-02",
      transcript: "t",
      visibility: "shared",
      people: [{ id: s.anna }],
      experiences: [{ kind: "Kurs", title: "Erste Stunde", present: [0], series: { name: "Hundeschule", rhythmDays: 7 } }],
    });
    const series = r.experiences[0].seriesId!;
    await unchecked()
      .updateTable("series")
      .set({ created_at: Date.parse("2026-09-02T20:00:00Z") })
      .where("id", "=", series)
      .execute();
    await addFollowUp(s.a, { kind: "session", personId: s.a.personId, seriesId: series, sessionDay: "2026-09-09", day: "2026-09-10" });
    const ex = await run(s.a, "experiences", { seriesId: series });
    expect(ex.guidance[0]).toBe(
      `The user ticked "Hundeschule" on 2026-09-09. Ask whether it happened: file it with record (series ${series}), or correct series_skip.`,
    );
    expect(JSON.stringify((await run(s.b, "experiences", { seriesId: series })).guidance)).not.toContain("ticked");
  });

  test("the partner can't close the user's follow-up with correct contact", async () => {
    const id = await addFollowUp(s.a, { kind: "overdue", personId: s.anna, day: "2026-10-30" });
    await expect(run(s.b, "correct", { action: "contact", id })).rejects.toThrow(/No such follow-up/);
    const row = await (await scope(s.a)).from("follow_ups").select(["contact", "closed_at"]).where("id", "=", id).executeTakeFirstOrThrow();
    expect(row).toEqual({ contact: 0, closed_at: null });
    expect(await openFollowUps(s.a)).toEqual([expect.objectContaining({ id })]);
  });

  test("groups marks the book's writers group", async () => {
    const { groups } = await run(s.a, "groups", {});
    expect(groups.filter((g: Json) => g.writers).map((g: Json) => g.name)).toEqual(["Unser Buch"]);
  });

  test("the read-only tools without anything to follow up answer with an empty next", async () => {
    expect((await run(s.a, "groups", {})).guidance).toEqual([]);
    expect((await run(s.a, "set_interval", { personId: s.anna, days: 14 })).guidance).toEqual([]);
    expect((await run(s.a, "get_transcript", { conversationId: s.dinner })).guidance).toEqual([]);
  });

  test("calendar_feed: an existing feed can't be shown again, so next offers replace", async () => {
    expect((await run(s.a, "calendar_feed", {})).guidance).toEqual([
      'Give the URL only to the user: anyone who has it can read these dates. In Google Calendar it goes under "From URL", which refreshes every few hours.',
    ]);
    expect((await run(s.a, "calendar_feed", {})).guidance).toEqual([
      "The user already has a feed, whose URL can't be shown again: tell them, and offer replace, which makes a new URL and stops the old one at once.",
    ]);
  });
});

describe("next never shows the other user's private items", () => {
  test("B's briefing and whats_due never ask about A's private situation; B's relate files anew beside A's private relationship", async () => {
    await run(s.a, "remember", {
      visibility: "private",
      facts: [{ person: s.anna, text: "heimliche Bewerbung", category: "work", kind: "situation", checkAfter: "2026-10-01" }],
    });
    expect(JSON.stringify((await run(s.a, "briefing", { personId: s.anna })).guidance)).toContain("heimliche Bewerbung");
    const seen = JSON.stringify([(await run(s.b, "briefing", { personId: s.anna })).guidance, (await run(s.b, "whats_due", {})).guidance]);
    expect(seen).not.toContain("heimliche Bewerbung");
    // A recorded Anna ↔ Tom as private Partner:in; to B it doesn't exist, so B's is new and next says nothing of A's.
    const rel = await run(s.b, "relate", { kind: "relationship", from: s.anna, to: s.tom, label: "Partner:in", inverse: "Partner:in", visibility: "shared" });
    expect(rel.relationships).toEqual([expect.objectContaining({ created: true })]);
    expect(rel.guidance).toEqual([]);
  });

  test("a merge by B counts only what B may see: A's private birthday of Tom moves, but not into B's count", async () => {
    const merge = await run(s.b, "correct", { action: "merge", id: s.anna, drop: s.tom });
    expect(merge.moved).toEqual({ facts: 0, promises: 0, dates: 0, exchanges: 0, relationships: 0, conversations: 0, groups: 0 });
    expect(merge.guidance).toEqual([
      'Merged Tom into Anna: nothing else moved, and "Tom" now finds Anna. Look over Anna\'s briefing for anything doubled and fix it with correct.',
    ]);
  });
});

describe("inbox", () => {
  const text = (t: string) => new TextEncoder().encode(t);
  beforeEach(() => vi.stubEnv("DATA_DIR", mkdtempSync(join(tmpdir(), "fb-inbox-"))));
  afterEach(() => vi.unstubAllEnvs());

  test("list shows the caller's waiting files only and says how to work them through", async () => {
    const mine = await shareFile(s.a, text("Patrick: Freitag Spieleabend"), "text/plain");
    await shareFile(s.b, text("Bobs Datei"), "text/plain");
    const r = await run(s.a, "inbox", { action: "list" });
    expect(r.files.map((f: Json) => f.id)).toEqual([mine.id]);
    expect(r.guidance).toEqual([
      "Work through each file with the user: file what it shows with record, passing its id in fileIds (its transcript is kept, the file goes); if nothing in it is worth filing, inbox done.",
      "Date what you file by when it happened: the day a file was shared (sharedOn) unless it shows another day, never the day it is reviewed.",
    ]);
    expect(r.files[0].sharedOn).toBe(today());
    expect((await run(s.b, "inbox", { action: "list" })).files).toHaveLength(1);
    expect(await run(s.a, "inbox", { action: "list" })).toMatchObject({ files: [expect.objectContaining({ id: mine.id })] });
  });

  test("with more than five waiting, five are shown and next says how many more", async () => {
    for (let i = 0; i < 7; i++) await shareFile(s.a, text(`Datei ${i}`), "text/plain");
    const r = await run(s.a, "inbox", { action: "list" });
    expect(r.files).toHaveLength(5);
    expect(r.guidance[2]).toBe("2 more wait; list again after these.");
  });

  test("files shared together are named as a batch, with what to do about them", async () => {
    const alone = await shareFile(s.a, text("Einzeln"), "text/plain");
    const one = await shareFile(s.a, text("Chat Teil 1"), "text/plain", "run-1234567");
    const two = await shareFile(s.a, text("Chat Teil 2"), "text/plain", "run-1234567");
    const r = await run(s.a, "inbox", { action: "list" });
    expect(r.files.map((f: Json) => [f.id, f.batchId])).toEqual([
      [one.id, "run-1234567"],
      [two.id, "run-1234567"],
      [alone.id, null],
    ]);
    expect(r.batches).toEqual([{ batchId: "run-1234567", ids: [one.id, two.id] }]);
    expect(r.guidance).toContain(
      `${one.id} and ${two.id} were shared together: offer to work them through as one thing, and pass all their ids to record in fileIds.`,
    );
    const inbox = TOOLS.find((t) => t.name === "inbox")!;
    expect(inbox.description).toMatch(/batchId/);
    expect(inbox.description).toMatch(/ask the user which/);
  });

  test("with several waiting that weren't shared together, Claude tells the user and asks which might be one thing", async () => {
    await shareFile(s.a, text("Chat Teil 1"), "text/plain");
    await shareFile(s.a, text("Chat Teil 2"), "text/plain");
    const r = await run(s.a, "inbox", { action: "list" });
    expect(r.guidance).toContain(
      "2 files wait. Tell the user so, and look across them: files that look like one thing although they were shared apart (the same chat or post, the same people, the same day) may be worked through together. Name them and ask whether to merge them before filing any.",
    );
  });

  test("a single waiting file brings no hint about merging", async () => {
    await shareFile(s.a, text("Allein"), "text/plain");
    expect((await run(s.a, "inbox", { action: "list" })).guidance.join()).not.toMatch(/merge/);
  });

  test("a batch isn't cut at the fifth file", async () => {
    for (let i = 0; i < 4; i++) await shareFile(s.a, text(`Datei ${i}`), "text/plain");
    for (let i = 0; i < 3; i++) await shareFile(s.a, text(`Teil ${i}`), "text/plain", "run-7654321");
    const r = await run(s.a, "inbox", { action: "list" });
    expect(r.files.filter((f: Json) => f.batchId === "run-7654321")).toHaveLength(3);
  });

  test("done closes several files at once, and none when one isn't the caller's", async () => {
    const one = await shareFile(s.a, text("eins"), "text/plain");
    const two = await shareFile(s.a, text("zwei"), "text/plain");
    const bobs = await shareFile(s.b, text("Bobs"), "text/plain");
    await expect(run(s.a, "inbox", { action: "done", ids: [one.id, bobs.id] })).rejects.toThrow(/No such file/);
    expect((await run(s.a, "inbox", { action: "list" })).files).toHaveLength(2);
    expect(await run(s.a, "inbox", { action: "done", ids: [one.id, two.id] })).toMatchObject({ done: true });
    expect((await run(s.a, "inbox", { action: "list" })).files).toEqual([]);
  });

  test("done deletes a file with nothing to file; not the partner's; upload is gone", async () => {
    const one = await shareFile(s.a, text("eins"), "text/plain");
    await expect(run(s.b, "inbox", { action: "done", id: one.id })).rejects.toThrow(/No such file/);
    expect(await run(s.a, "inbox", { action: "done", id: one.id })).toMatchObject({ done: true, guidance: [] });
    expect((await run(s.a, "inbox", { action: "list" })).files).toEqual([]);
    expect(await fileContent(s.a, one.id)).toBeNull();
    await expect(run(s.a, "inbox", { action: "done" })).rejects.toThrow(/id/);
    await expect(run(s.a, "inbox", { action: "upload" })).rejects.toThrow();
  });
});

test("record names the journal entries it filed, and that they are private", async () => {
  const r = await run(s.a, "record", {
    date: "2026-10-22",
    transcript: "Ich frage mich, ob ich den Job wechseln will.",
    visibility: "shared",
    people: [],
    journal: [{ text: "Ich frage mich, ob ich den Job wechseln will." }],
  });
  expect(r.journal).toEqual([expect.objectContaining({ visibility: "private", url: expect.stringMatching(/^\/journal#journal-/) })]);
  expect(r.guidance).toContain("The journal entry is private to the user: say so in the read-back.");
});

test("journal hands Claude the entries of a period to interpret, never to diagnose", async () => {
  await run(s.a, "record", {
    date: "2026-10-20",
    transcript: "t",
    visibility: "shared",
    people: [{ id: s.anna }],
    journal: [{ text: "Viel Stress im Job.", mentions: [0] }],
  });
  const r = await run(s.a, "journal", { from: "2026-10-01", to: "2026-10-31" });
  expect(r.entries.map((e: Json) => e.text)).toEqual(["Viel Stress im Job."]);
  expect(r.guidance).toEqual([
    "Interpret these entries for the user: the themes that come back, what changed over the period, and how the people and conversations they name tie in, quoting entries by their date. Reflect patterns; never diagnose or give health advice, and on heavy themes point gently to real help.",
  ]);
  expect((await run(s.a, "journal", { from: "2026-01-01", to: "2026-01-31" })).guidance).toEqual([
    "No journal entries in this period: say so, and offer to look at another one.",
  ]);
  expect((await run(s.b, "journal", { from: "2026-10-01", to: "2026-10-31" })).entries).toEqual([]);
});

describe("rambles over MCP (review I3, I4)", () => {
  let s: Seed;
  beforeEach(async () => {
    s = await seed();
  });
  const journalOnly = (v: Seed["a"]) =>
    run(v, "record", { date: today(), transcript: "Nur über mich.", visibility: "shared", people: [], journal: [{ text: "Nur über mich." }] });

  test("get_transcript reads a ramble by its id; share_transcript shares it by its id", async () => {
    const r = await journalOnly(s.a);
    const got = await run(s.a, "get_transcript", { rambleId: r.rambleId });
    expect(got).toMatchObject({ rambleId: r.rambleId, conversationId: null, transcript: "Nur über mich." });
    await run(s.a, "correct", { action: "visibility", table: "journal_entries", id: r.journal[0].id, visibility: "shared" });
    await run(s.a, "correct", { action: "share_transcript", id: r.rambleId });
    expect((await run(s.b, "get_transcript", { rambleId: r.rambleId })).transcript).toBe("Nur über mich.");
  });

  test("correct delete_ramble deletes a ramble and every part of it, for its recorder", async () => {
    const r = await journalOnly(s.a);
    await run(s.a, "correct", { action: "delete_ramble", id: r.rambleId });
    expect((await run(s.a, "journal", {})).entries.map((e: Json) => e.id)).not.toContain(r.journal[0].id);
  });
});

describe("experiences over MCP", () => {
  let s: Seed;
  beforeEach(async () => {
    s = await seed();
  });
  const lived = (v: Seed["a"], date: string, kind: string, title: string, extra: object = {}) =>
    run(v, "record", { date: today(), transcript: title, visibility: "shared", people: [], experiences: [{ date, kind, title, ...extra }] });

  test("record reads back an experience with its day and series", async () => {
    const r = await lived(s.a, "2026-10-28", "Kurs", "Erste Stunde Hundeschule", {
      place: "Hundeschule Pfotenglück",
      series: { name: "Hundeschule mit Toffee", rhythmDays: 7 },
    });
    expect(r.experiences).toHaveLength(1);
    expect(r.guidance.join(" ")).toContain("Hundeschule mit Toffee");
  });

  test("experiences filters by kind and period and returns the kinds and series in use", async () => {
    await lived(s.a, "2025-03-01", "Konzert", "Beatsteaks");
    await lived(s.a, "2025-11-20", "Konzert", "Wanda");
    await lived(s.a, "2026-02-02", "Konzert", "Seeed");
    await lived(s.a, "2026-10-28", "Kurs", "Hundeschule", { series: { name: "Hundeschule mit Toffee", rhythmDays: 7 } });
    const r = await run(s.a, "experiences", { kind: "konzert", from: "2025-01-01", to: "2025-12-31" });
    expect(r.experiences.map((e: Json) => e.title)).toEqual(["Wanda", "Beatsteaks"]);
    expect(r.kinds).toEqual(expect.arrayContaining(["Konzert", "Kurs"]));
    expect(r.series.map((x: Json) => x.name)).toEqual(["Hundeschule mit Toffee"]);
    expect(r.guidance.join(" ")).toContain("dates");
  });

  test("places finds a place by another name; correct renames, adds other names and merges", async () => {
    const r = await lived(s.a, "2026-10-28", "Kurs", "Hundeschule", { place: "Pfotenglück" });
    const [p] = (await run(s.a, "places", { name: "Pfotenglück" })).places;
    await run(s.a, "correct", { action: "place_alias", id: p.id, alias: "die Hundeschule" });
    expect((await run(s.a, "places", { name: "die Hundeschule" })).places.map((x: Json) => x.id)).toEqual([p.id]);
    await run(s.a, "correct", { action: "place_rename", id: p.id, name: "Hundeschule Pfotenglück" });
    const other = await lived(s.a, "2026-10-28", "Kurs", "Probestunde", { place: { name: "Hundeschule am See", confirmedNew: true } });
    const [drop] = (await run(s.a, "places", { name: "Hundeschule am See" })).places;
    await run(s.a, "correct", { action: "place_merge", id: p.id, drop: drop.id });
    expect((await run(s.a, "experiences", {})).experiences.every((e: Json) => e.place?.id === p.id)).toBe(true);
    void r;
    void other;
  });
});

describe("nested places over MCP", () => {
  let s: Seed;
  beforeEach(async () => {
    s = await seed();
  });
  const met = (v: Seed["a"], place: unknown) =>
    run(v, "record", {
      date: today(),
      transcript: "t",
      visibility: "shared",
      people: [{ id: s.anna }],
      conversations: [{ kind: "in_person", summary: "Treffen", present: [0], place }],
    });

  test("places answers where we were with someone, and what is inside a place", async () => {
    const r = await met(s.a, { name: "Olympiahalle", in: "München" });
    expect(r.guidance.join(" ")).toContain('Read back where "Olympiahalle" sits');
    const [oly] = (await run(s.a, "places", { person: s.anna })).places;
    expect(oly).toMatchObject({ name: "Olympiahalle", times: 1, last: today(), parents: [{ name: "München" }] });
    const muc = oly.parents[0].id;
    expect((await run(s.a, "places", { inside: muc })).places.map((p: Json) => p.name)).toEqual(["Olympiahalle"]);
    await expect(run(s.a, "places", {})).rejects.toThrow();
    await expect(run(s.a, "places", { name: "x", person: s.anna })).rejects.toThrow();
    const places = TOOLS.find((t) => t.name === "places")!;
    expect(places.description).toMatch(/where were we with/);
  });

  test("correct sets where a place sits, its address and whose home it is", async () => {
    await met(s.a, "Annas Wohnung");
    await met(s.a, { name: "Nürnberg", confirmedNew: true });
    const id = async (n: string) => (await run(s.a, "places", { name: n })).places.find((p: Json) => p.name === n).id;
    const home = await id("Annas Wohnung");
    await run(s.a, "correct", { action: "place_parent", id: home, parent: await id("Nürnberg") });
    await run(s.a, "correct", { action: "place_address", id: home, address: "Hauptstraße 5" });
    await run(s.a, "correct", { action: "place_owner", id: home, person: s.anna, private: true });
    expect((await run(s.a, "places", { name: "Annas Wohnung" })).places[0]).toMatchObject({
      address: "Hauptstraße 5",
      parents: [{ name: "Nürnberg" }],
      owners: [{ id: s.anna }],
    });
    expect((await run(s.b, "places", { name: "Annas Wohnung" })).places[0].owners).toEqual([]);
    await run(s.a, "correct", { action: "place_unowner", id: home, person: s.anna });
    await run(s.a, "correct", { action: "place_parent", id: home, parent: null });
    await run(s.a, "correct", { action: "place_address", id: home, address: null });
    expect((await run(s.a, "places", { name: "Annas Wohnung" })).places[0]).toMatchObject({ address: null, parents: [], owners: [] });
  });

  test("remember files a home, and the descriptions tell Claude how", async () => {
    const r = await run(s.a, "remember", { visibility: "shared", homes: [{ person: s.anna, place: { name: "Annas Wohnung", address: "Hauptstraße 5" } }] });
    expect(r.counts.homes).toBe(1);
    expect(TOOLS.find((t) => t.name === "remember")!.description).toMatch(/homes/);
    expect(TOOLS.find((t) => t.name === "record")!.description).toMatch(/\bin\b.*address.*owners/s);
    expect(TOOLS.find((t) => t.name === "record")!.description).toMatch(/moved/);
  });
});

describe("series over MCP", () => {
  let s: Seed;
  beforeEach(async () => {
    s = await seed();
  });
  test("correct series_skip marks a day skipped, edit ends a series, and a briefing carries the experiences", async () => {
    const r = await run(s.a, "record", {
      date: today(),
      transcript: "t",
      visibility: "shared",
      people: [{ id: s.anna }],
      experiences: [{ date: "2026-10-28", kind: "Kurs", title: "Erste Stunde", present: [0], series: { name: "Hundeschule mit Toffee", rhythmDays: 7 } }],
    });
    const id = r.experiences[0].seriesId;
    await run(s.a, "correct", { action: "series_skip", id, date: "2026-11-04" });
    await run(s.a, "correct", { action: "edit", table: "series", id, patch: { endsOn: "2026-12-16" } });
    const b = await run(s.a, "briefing", { personId: s.anna });
    expect(b.experiences.map((e: Json) => e.title)).toEqual(["Erste Stunde"]);
  });
});

describe("missed sessions over MCP", () => {
  let s: Seed;
  beforeEach(async () => {
    s = await seed();
  });
  test("whats_due's next asks how a missed session went, or whether it was skipped", async () => {
    const r = await run(s.a, "record", {
      date: "2026-09-02",
      transcript: "t",
      visibility: "shared",
      people: [],
      experiences: [{ kind: "Kurs", title: "Erste", series: { name: "Hundeschule mit Toffee", rhythmDays: 7 } }],
    });
    await unchecked()
      .updateTable("series")
      .set({ created_at: Date.parse("2026-09-02T20:00:00Z") })
      .where("id", "=", r.experiences[0].seriesId)
      .execute();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-10T09:00:00Z"));
    try {
      const due = await run(s.a, "whats_due", {});
      expect(due.guidance.join(" ")).toContain('Ask how "Hundeschule mit Toffee" on 2026-09-09 went');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("tools run in a book", () => {
  let w: Awaited<ReturnType<typeof seedWorkBook>>;
  beforeEach(async () => {
    w = await seedWorkBook(s);
  });
  const ramble = (people: object[], book?: string) => ({
    ...(book ? { book } : {}),
    date: "2026-10-30",
    transcript: "Lunch with Jana from the client.",
    visibility: "shared",
    conversations: [{ kind: "in_person", summary: "Lunch with Jana.", present: [0] }],
    people,
  });

  test("record without a book fails for a user with two books, naming them", async () => {
    await expect(run(w.a, "record", ramble([{ name: "Jana" }]))).rejects.toThrow(/Unser Buch, Arbeit/);
  });

  test("record with book Arbeit files there and says so", async () => {
    const r = await run(w.a, "record", ramble([{ name: "Jana" }], "Arbeit"));
    expect(r.book).toEqual({ id: w.work.bookId, name: "Arbeit" });
    expect(r.guidance).toContain("Say that it went to the book Arbeit.");
    const jana = (r.people as { id: string }[])[0].id;
    expect((await inBookOf(w.a, [jana]))?.bookId).toBe(w.work.bookId);
  });

  test("record into one book with a person of the other is refused with the person's book", async () => {
    await expect(run(w.a, "record", ramble([{ id: w.boss }], "Unser Buch"))).rejects.toThrow(/in the book Arbeit, not Unser Buch/);
  });

  test("briefing of a person reads that person's book", async () => {
    const r = await run(w.a, "briefing", { personId: w.lena2 });
    expect(r.parts).toEqual([{ book: { id: w.work.bookId, name: "Arbeit" }, id: w.lena2 }]);
    expect(JSON.stringify(r)).toContain("leads the launch");
    expect(JSON.stringify(r)).not.toContain("thinking about quitting");
    expect(r.guidance).not.toContain("Say that it went to the book Arbeit.");
  });

  test("find_person is one flat list, each with its book; Lena of two books asks whether she is the same", async () => {
    const r = await run(w.a, "find_person", { name: "Lena" });
    expect(r.people.map((p: Json) => [p.id, p.book.name, p.parts.length])).toEqual([
      [s.lena, "Unser Buch", 1],
      [w.lena2, "Arbeit", 1],
    ]);
    expect(r.people[0].context).toContain("in Unser Buch");
    expect(r.guidance.join(" ")).toContain(`Ask the user whether Lena (Unser Buch) is the same person as Lena (Arbeit)`);
    expect(r.guidance.join(" ")).toContain(`people (link: [${s.lena}, ${w.lena2}])`);
    const b = await toolByName("find_person")!.run(s.b, { name: "Lena" });
    expect((b.people as Json[]).map((p) => p.book.name)).toEqual(["Unser Buch"]);
    expect((b.guidance as string[]).join(" ")).not.toContain("same person");
  });

  test("people link makes Lena one entry with two parts; unlink splits her again; not_same stops the question", async () => {
    const linked = await run(w.a, "people", { link: [s.lena, w.lena2] });
    expect(linked.parts.map((p: Json) => p.id)).toEqual([s.lena, w.lena2]);
    const lenas = (await run(w.a, "people", {})).people.filter((p: Json) => p.name === "Lena");
    expect(lenas).toHaveLength(1);
    expect(lenas[0].parts.map((p: Json) => p.book.name)).toEqual(["Unser Buch", "Arbeit"]);
    expect((await run(w.a, "find_person", { name: "Lena" })).people).toHaveLength(1);
    await run(w.a, "people", { unlink: w.lena2 });
    expect((await run(w.a, "people", {})).people.filter((p: Json) => p.name === "Lena")).toHaveLength(2);
    await run(w.a, "people", { not_same: [s.lena, w.lena2] });
    expect((await run(w.a, "find_person", { name: "Lena" })).guidance.join(" ")).not.toContain("same person");
    await expect(run(w.a, "people", { link: [s.lena, w.lena2], unlink: s.lena })).rejects.toThrow(/one of/);
  });

  test("whats_due is one flat list", async () => {
    await remember(s.a, { visibility: "shared", dates: [{ person: s.anna, kind: "birthday", date: `--${today().slice(5)}`, yearly: true }] });
    await remember(w.work, { visibility: "shared", dates: [{ person: w.boss, kind: "birthday", date: `--${today().slice(5)}`, yearly: true }] });
    const due = await run(w.a, "whats_due", {});
    expect(due.books).toBeUndefined();
    expect(new Set(due.items.filter((i: Json) => i.kind === "date").map((i: Json) => i.book.name))).toEqual(new Set(["Unser Buch", "Arbeit"]));
  });

  test("briefing of either part is the merged briefing, items marked with their book", async () => {
    await run(w.a, "people", { link: [s.lena, w.lena2] });
    for (const id of [s.lena, w.lena2]) {
      const b = await run(w.a, "briefing", { personId: id });
      expect(b.parts.map((p: Json) => p.book.name)).toEqual(["Unser Buch", "Arbeit"]);
      expect(b.known.find((f: Json) => f.text === "leads the launch").book.name).toBe("Arbeit");
      expect(b.guidance.join(" ")).toContain("Lena is in Unser Buch and Arbeit");
    }
  });

  test("move into the book of the other part says to offer a merge", async () => {
    await run(w.a, "people", { link: [s.lena, w.lena2] });
    const r = await run(w.a, "move", { people: [s.lena], to: "Arbeit" });
    expect(r.people[0].twin).toBe(w.lena2);
    expect(r.guidance.join(" ")).toContain(`offer to merge them with correct (merge, id ${w.lena2}, drop ${r.people[0].id})`);
  });

  test("correct on an item takes the item's book", async () => {
    const fact = await (await scope(w.work)).from("facts").select("id").where("person_id", "=", w.boss).executeTakeFirstOrThrow();
    const r = await run(w.a, "correct", { action: "outdated", id: fact.id });
    expect(r.book).toEqual({ id: w.work.bookId, name: "Arbeit" });
  });
});

describe("books and move", () => {
  test("books lists and creates", async () => {
    const list = await toolByName("books")!.run(s.a, { action: "list" });
    expect(list.books).toEqual([
      {
        id: s.a.bookId,
        name: "Unser Buch",
        role: "owner",
        members: [
          { id: s.a.userId, name: "Alice", role: "owner" },
          { id: s.b.userId, name: "Bob", role: "admin" },
        ],
      },
    ]);
    const made = await toolByName("books")!.run(s.a, { action: "create", name: "Arbeit" });
    expect(made.created).toEqual({ id: expect.any(String), name: "Arbeit" });
    expect((made.guidance as string[]).join(" ")).toContain("name the book");
    await expect(toolByName("books")!.run(s.a, { action: "create" })).rejects.toThrow(/name/);
  });

  test("move moves and gives the new links", async () => {
    const w = await seedWorkBook(s);
    await remember(s.b, { visibility: "private", facts: [{ person: s.lena, text: "owes me a book", category: "other" }] });
    const r = (await toolByName("move")!.run(w.a, { people: [s.lena], to: "Arbeit" })) as Json;
    expect(r.book).toEqual({ id: w.work.bookId, name: "Arbeit" });
    expect(r.people[0]).toMatchObject({ name: "Lena", remains: true, url: expect.stringContaining("/p/") });
    expect((r.guidance as string[]).join(" ")).toContain("stays in the old book");
    expect(toolByName("move")!.annotations.destructiveHint).toBe(true);
    await expect(toolByName("move")!.run(w.a, { to: "Arbeit" })).rejects.toThrow();
  });
});

describe("review fixes", () => {
  test("find_person's next looks across every book", async () => {
    const w = await seedWorkBook(s);
    const find = async (name: string) => ((await toolByName("find_person")!.run(w.a, { name })).guidance as string[]).join(" ");
    expect(await find("Chefin")).not.toContain("No one");
    expect(await find("Anna")).not.toContain("No one");
    const lena = await find("Lena");
    expect(lena).toContain("2 people match");
    expect(lena).toContain("in Arbeit");
    expect(lena).toContain("in Unser Buch");
    expect(await find("Zacharias")).toContain("No one in any of the user's books");
  });

  test("a list tool says nothing is there only when no book has anything", async () => {
    const w = await seedWorkBook(s);
    const next = ((await toolByName("search")!.run(w.a, { query: "launch" })).guidance as string[]).join(" ");
    expect(next).not.toContain("Nothing holds");
  });

  test("remember about the user's own person runs in that person's book", async () => {
    const w = await seedWorkBook(s);
    const r = await toolByName("remember")!.run(w.a, { visibility: "shared", facts: [{ person: w.work.personId, text: "leads the team", category: "work" }] });
    expect(r.book).toEqual({ id: w.work.bookId, name: "Arbeit" });
    expect(toolByName("remember")!.input.shape).not.toHaveProperty("book");
  });

  test("move doesn't claim what another member keeps private", async () => {
    const w = await seedWorkBook(s);
    await remember(s.b, { visibility: "private", facts: [{ person: s.lena, text: "owes me a book", category: "other" }] });
    const r = await toolByName("move")!.run(w.a, { people: [s.lena], to: "Arbeit" });
    expect(JSON.stringify(r.guidance)).not.toMatch(/private/i);
    expect(JSON.stringify(toolByName("move")!.output.toJSONSchema())).not.toMatch(/another member/i);
  });
});

test("books manages a book by its role", async () => {
  const books = (v: Seed["a"], args: object) => toolByName("books")!.run(v, args);
  const inv = await books(s.a, { action: "invite", book: "Unser Buch", role: "member" });
  expect((inv.invitation as { url: string }).url).toMatch(/^\/invite\/fbi_/);
  expect((inv.guidance as string[]).join(" ")).toContain("works once");
  expect(((await books(s.a, { action: "invitations", book: "Unser Buch" })).invitations as unknown[]).length).toBe(1);
  await books(s.a, { action: "revoke", book: "Unser Buch", id: (inv.invitation as { id: string }).id });
  await books(s.b, { action: "rename", book: "Unser Buch", name: "Zuhause" });
  const list = (await books(s.a, { action: "list" })).books as { name: string; members: { id: string; name: string; role: string }[] }[];
  expect(list[0]).toMatchObject({
    name: "Zuhause",
    members: [
      { id: s.a.userId, name: "Alice", role: "owner" },
      { id: s.b.userId, name: "Bob", role: "admin" },
    ],
  });
  await books(s.a, { action: "set_role", book: "Zuhause", user: s.b.userId, role: "member" });
  await expect(books(s.b, { action: "invite", book: "Zuhause" })).rejects.toThrow(/owner or admin/);
  await expect(books(s.b, { action: "leave", book: "Zuhause" })).rejects.toThrow(/only book/);
  expect(toolByName("books")!.description).toMatch(/confirm/i);
});
