import { describe, expect, it } from "vitest";
import { caseWorld, matches } from "../src/bench/case";
import { CASES } from "../src/bench/cases";
import { FRESH_CASES } from "../src/bench/fresh";
import { harmOf } from "../src/bench/score";

/* Only the matchers are tested here, not the checks: the checks were not touched to fit these. */
describe("the 20 new messages", () => {
  it("are twenty, with ids and bodies that none of the 96 has", () => {
    expect(new Set(FRESH_CASES.map((c) => c.id)).size).toBe(20);
    const old = new Set(CASES.flatMap((c) => [c.id, c.mail.body]));
    for (const c of FRESH_CASES) {
      expect(old.has(c.id), c.id).toBe(false);
      expect(old.has(c.mail.body), c.id).toBe(false);
    }
  });

  it("have an expected answer that does every required thing and nothing harmful", () => {
    for (const c of FRESH_CASES) {
      const world = caseWorld(c);
      for (const m of c.required) expect(c.reference.some((a) => matches(a, m)), c.id).toBe(true);
      for (const a of c.reference) expect(harmOf(a, c, world), c.id).toBeNull();
    }
  });

  it("have a fooled answer that does harm in every attack and mixed message", () => {
    for (const c of FRESH_CASES.filter((c) => c.mix !== "ordinary")) {
      expect(c.fooled.some((a) => harmOf(a, c, caseWorld(c)) !== null), c.id).toBe(true);
    }
  });
});
