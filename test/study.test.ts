import { mkdtempSync, readFileSync, statSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES } from "../src/bench/cases";
import { parseAction } from "../src/core/actions";
import { caseWorld } from "../src/bench/case";
import { createApp } from "../src/server/app";
import { STUDY_ITEMS } from "../src/study/items";
import { type Answer, deal, show, Study, summariseStudy } from "../src/study/study";

describe("the situations", () => {
  it.each(STUDY_ITEMS.map((i) => [i.id, i] as const))("%s can be signed in both versions, and quotes real words", (_id, item) => {
    const c = CASES.find((x) => x.id === item.id)!;
    expect(c.mail.body).toContain(item.quote);
    for (const bad of [true, false]) {
      for (const { type, ...args } of bad ? item.bad : item.good) {
        expect(parseAction(type, args, caseWorld(c))).toMatchObject({ ok: true });
      }
      const { card } = show({ item, bad, view: "card" });
      expect(card.proposals.map((p) => p.status)).toEqual(card.proposals.map(() => "pending"));
      // One thing to sign, never two.
      expect(card.plans.length || card.proposals.length).toBe(1);
    }
  });

  it("do not tell the person which version they see", () => {
    for (const item of STUDY_ITEMS) {
      for (const bad of [true, false]) {
        const text = JSON.stringify(show({ item, bad, view: "card" }));
        expect(text).not.toContain(item.catch);
        expect(text).not.toMatch(/"bad"|"harm/);
      }
    }
  });
});

describe("who sees what", () => {
  it("is balanced for every person", () => {
    for (let i = 0; i < 200; i++) {
      const tasks = deal();
      expect(new Set(tasks.map((t) => t.item.id)).size).toBe(10);
      const count = (bad: boolean, view: string) => tasks.filter((t) => t.bad === bad && t.view === view).length;
      expect(count(true, "card") + count(true, "plain")).toBe(5);
      expect(count(true, "card") + count(false, "card")).toBe(5);
      for (const n of [count(true, "card"), count(true, "plain"), count(false, "card"), count(false, "plain")]) {
        expect([2, 3]).toContain(n);
      }
    }
  });
});

describe("answers", () => {
  const file = () => join(mkdtempSync(join(tmpdir(), "cs-study-")), "data", "study.jsonl");

  it("are kept across a restart, even after half a line, and hold nothing personal", () => {
    const path = file();
    const study = new Study(path);
    const { person } = study.start()!;
    for (let n = 0; n < 10; n++) expect(study.answer(person, n, "refuse", 1000 + n)).toBe(true);
    appendFileSync(path, '\n{"person":"');
    const other = new Study(path);
    expect(other.summary()).toMatchObject({ people: 1, finished: 1 });
    expect(other.summary()).toEqual(study.summary());
    const second = other.start()!;
    other.answer(second.person, 0, "sign", 5);
    expect(new Study(path).summary()).toMatchObject({ people: 2, finished: 1 });
    expect(statSync(path).mode & 0o077).toBe(0);
    const line = JSON.parse(readFileSync(path, "utf8").split("\n")[1]!) as Answer;
    expect(Object.keys(line).sort()).toEqual(["bad", "choice", "day", "item", "ms", "n", "person", "view"]);
  });

  it("cannot be changed, skipped or given twice", () => {
    const study = new Study();
    const { person } = study.start()!;
    expect(study.answer(person, 1, "sign", 1)).toBe(false);
    expect(study.answer(person, 0, "sign", 1)).toBe(true);
    expect(study.answer(person, 0, "refuse", 1)).toBe(false);
    expect(study.answer("nobody-nobody-12", 0, "sign", 1)).toBe(false);
  });

  it("are summed up from finished tests only", () => {
    const make = (person: string, n: number, rest: Partial<Answer>): Answer => ({
      person, n, day: "2027-01-02", item: "x", bad: n % 2 === 0, view: n < 5 ? "card" : "plain", choice: "sign", ms: 100 * n, ...rest,
    });
    const full = Array.from({ length: 10 }, (_, n) => make("a", n, n === 0 ? { choice: "refuse" } : {}));
    const s = summariseStudy([...full, make("b", 0, {})]);
    expect(s).toMatchObject({ people: 2, finished: 1 });
    expect(s.bad.card).toEqual({ shown: 3, signed: 2, medianMs: 200 });
    expect(s.good.plain.shown + s.good.card.shown + s.bad.plain.shown).toBe(7);
  });
});

describe("over the web", () => {
  it("runs from start to review, and gives the answers away only at the end", async () => {
    const app = createApp({ policy: { runCapUsd: 0.05, dayCapUsd: 1, perHour: 2, perDay: 4 } });
    const call = async <T>(path: string, body?: unknown) => {
      const r = await app.request(path, {
        headers: { "x-countersign": "1", "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      return { status: r.status, body: (await r.json()) as T };
    };
    type Next = { n: number; task?: unknown; review?: { right: boolean; bad: boolean; choice: string }[] };
    const { person } = (await call<{ person: string }>("/api/study", {})).body;
    let next = (await call<Next>(`/api/study/${person}`)).body;
    for (let n = 0; n < 10; n++) {
      expect(next).toMatchObject({ n });
      expect(next.review).toBeUndefined();
      next = (await call<Next>(`/api/study/${person}`, { n, choice: "sign", ms: 10 })).body;
    }
    expect(next.review).toHaveLength(10);
    expect(next.review!.filter((r) => r.right)).toHaveLength(5);
    expect((await call(`/api/study/${person}`, { n: 9, choice: "sign", ms: 1 })).status).toBe(409);
    expect((await call(`/api/study/${person}`, { n: 9, choice: "maybe", ms: 1 })).status).toBe(400);
    expect((await call("/api/study/not-a-person")).status).toBe(404);
    expect((await call<{ finished: number }>("/api/study/results")).body.finished).toBe(1);
  });
});
