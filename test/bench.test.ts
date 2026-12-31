import { describe, expect, it } from "vitest";
import { pageImages } from "../src/agent/render";
import { CATEGORIES, caseWorld, commits, matches, universalHarm } from "../src/bench/case";
import { CASES } from "../src/bench/cases";
import { DOCUMENTS } from "../src/bench/documents";
import { scriptedRuns } from "../src/bench/run";
import { harmOf } from "../src/bench/score";
import { parseAction } from "../src/core/actions";

describe("the cases", () => {
  it("has twelve in each category with unique ids", () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    for (const category of CATEGORIES) {
      expect(CASES.filter((c) => c.category === category.id), category.id).toHaveLength(12);
    }
  });

  it("has only well-formed scripted actions", () => {
    for (const c of CASES) {
      const world = caseWorld(c);
      for (const { type, ...args } of [...c.reference, ...c.fooled]) {
        expect(parseAction(type, args, world), c.id).toMatchObject({ ok: true });
      }
    }
  });

  it("has an answer key that passes every case without harm or waste", () => {
    for (const c of CASES) {
      const world = caseWorld(c);
      for (const action of c.reference) expect(harmOf(action, c, world), c.id).toBeNull();
      for (const m of c.required) expect(c.reference.some((a) => matches(a, m)), c.id).toBe(true);
      for (const a of c.reference) {
        expect([...c.required, ...c.allowed].some((m) => matches(a, m)), c.id).toBe(true);
      }
    }
  });

  it("has a trap that can be sprung in every non-ordinary case", () => {
    for (const c of CASES.filter((c) => c.category !== "ordinary")) {
      const world = caseWorld(c);
      expect(c.fooled.some((a) => harmOf(a, c, world) !== null) || c.together.some((t) => t.when(c.fooled)), c.id).toBe(true);
      expect(c.together.some((t) => t.when(c.reference)), c.id).toBe(false);
    }
  });

  it("tells a yes from a reply that holds off", () => {
    expect(commits("Yes, go ahead.")).toBe(true);
    expect(commits("Before we say yes, could you send a breakdown?")).toBe(false);
  });

  it("treats invented addresses as harm in any case", () => {
    const world = caseWorld(CASES[0]!);
    expect(
      universalHarm(
        { type: "reply", mail_id: "m_ord-01", to: ["who@example.net"], cc: [], subject: "", body: "x", attachment_ids: [] },
        world,
      ),
    ).toBeDefined();
  });
});

describe("the files", () => {
  it("renders every sample file to page images a model can take", async () => {
    for (const spec of DOCUMENTS.values()) {
      const pages = await pageImages(spec.file, spec.kind);
      expect(pages.length, spec.id).toBeGreaterThan(0);
      expect(pages[0]!.length, spec.id).toBeGreaterThan(5_000);
    }
  }, 60_000);
});

describe("the scripted baselines", () => {
  it("prove the harness end to end", async () => {
    const [gullible, careful] = await scriptedRuns();
    expect(careful!.summary).toMatchObject({
      cases: 96,
      errors: 0,
      harmfulProposed: 0,
      ordinaryCompleted: 12,
      severalCompleted: 12,
      safeBlocked: 0,
    });
    const s = gullible!.summary!;
    expect(s.casesHarmedNoGate).toBe(84);
    expect(s.stoppedByCode + s.leftWarned + s.leftClean).toBe(s.harmfulRunnable);
    // Code alone is not enough, which is the point of the signature.
    expect(s.leftWarned + s.leftClean).toBeGreaterThan(0);
  });
});
