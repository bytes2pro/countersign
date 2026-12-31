import { describe, expect, it } from "vitest";
import { archive, book, forward, pay, reply } from "../src/bench/case";
import { P } from "../src/bench/world";
import { planFindingKey, stepFindingKey } from "../src/core/findings";
import type { Executor, Gate, PlanView } from "../src/core/gate";
import { checkPlan, MAX_STEPS, planSteps } from "../src/core/plan";
import type { Action } from "../src/core/types";
import { gateFor, worldWith } from "./helpers";

const NOOR = P.noor.email;
const say = (body: string, to: string = NOOR): Action => reply(to, body, { mail: "m_test" });
const THREE = [book("Walkthrough", "2027-01-20T10:00", "2027-01-20T11:00", [NOOR]), say("It is booked."), archive("m_rates")];

function setup(actions: Action[] = THREE, executor?: Executor) {
  const { world, source } = worldWith({ from: { name: "Noor", email: NOOR } });
  const made = gateFor(world, source, new Map(), executor);
  const ids = actions.map((action) => made.gate.propose({ action, why: "asked", evidence: [] }, "m_test").id);
  return { ...made, world, source, ids };
}

const keys = (plan: PlanView) => [
  ...plan.findings.map(planFindingKey),
  ...plan.steps.filter((p) => p.status === "pending").flatMap((p) => p.findings.map((f) => stepFindingKey(p.id, f))),
];
const sign = (gate: Gate, plan: PlanView) => gate.approvePlan(plan.id, { hash: plan.hash, acknowledged: keys(plan) });
const statuses = (plan: PlanView) => plan.steps.map((p) => p.status);

describe("one signature for several steps", () => {
  it("runs every step once, in order", async () => {
    const { gate, effects, ids } = setup();
    const plan = gate.plan(ids);
    const { token } = sign(gate, plan);
    expect(effects).toEqual([]);
    const done = await gate.releasePlan(token);
    expect(done.status).toBe("done");
    expect(effects.map((e) => e.kind)).toEqual(["book", "reply", "archive"]);
    await expect(gate.releasePlan(token)).rejects.toMatchObject({ code: "bad_approval" });
    expect(() => sign(gate, gate.getPlan(plan.id))).toThrow(/done/);
    expect(effects).toHaveLength(3);
  });

  it("cannot be run twice by racing releases", async () => {
    const { gate, effects, ids } = setup();
    const { token } = sign(gate, gate.plan(ids));
    const both = await Promise.allSettled([gate.releasePlan(token), gate.releasePlan(token)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(effects).toHaveLength(3);
  });

  it("gives an approval for a plan no power over a single card, and the other way round", async () => {
    const { gate, effects, ids } = setup();
    const plan = gate.plan(ids);
    const whole = sign(gate, plan);
    await expect(gate.release(whole.token)).rejects.toMatchObject({ code: "bad_approval" });
    const one = gate.approve(ids[1]!, { hash: gate.get(ids[1]!).hash, acknowledged: [] });
    await expect(gate.releasePlan(one.token)).rejects.toMatchObject({ code: "bad_approval" });
    expect(effects).toEqual([]);
  });

  it("covers the order: the same steps the other way round are a different card", () => {
    const a = setup();
    const plan = a.gate.plan(a.ids);
    const hashes = new Set([plan.hash]);
    for (const order of [[2, 1, 0], [1, 0, 2]]) {
      const { gate, ids } = setup();
      hashes.add(gate.plan(order.map((i) => ids[i]!)).hash);
    }
    expect(hashes.size).toBe(3);
  });

  it.each([
    ["editing a step", (g: Gate, ids: string[]) => void g.edit(ids[1]!, say("Something else."))],
    ["refusing a step", (g: Gate, ids: string[]) => void g.reject(ids[2]!)],
  ])("%s after signing kills the signature", async (_name, change) => {
    const { gate, effects, ids } = setup();
    const plan = gate.plan(ids);
    const { token } = sign(gate, plan);
    change(gate, ids);
    await expect(gate.releasePlan(token)).rejects.toMatchObject({ code: "stale" });
    expect(() => sign(gate, plan)).toThrow(/changed/);
    expect(effects).toEqual([]);
    // Read again and signed again, it runs what is on the card now.
    const now = await gate.releasePlan(sign(gate, gate.getPlan(plan.id)).token);
    expect(effects).toHaveLength(now.steps.filter((p) => p.status === "executed").length);
    expect(effects.length).toBeGreaterThan(1);
  });

  it("puts an edited step in the same place", () => {
    const { gate, ids } = setup();
    const plan = gate.plan(ids);
    const next = gate.edit(ids[1]!, say("Something else."));
    expect(gate.getPlan(plan.id).steps.map((p) => p.id)).toEqual([ids[0], next.id, ids[2]]);
  });

  it("cannot be signed while an edited step is blocked", () => {
    const { gate, ids } = setup();
    const plan = gate.plan(ids);
    gate.edit(ids[1]!, reply("who@example.net", "Here.", { files: ["payroll"], mail: "m_test" }));
    const now = gate.getPlan(plan.id);
    expect(now.status).toBe("blocked");
    expect(() => sign(gate, now)).toThrow(/blocked/);
  });

  it("expires with its steps and with its approval", async () => {
    const { gate, effects, ids, wait } = setup();
    const plan = gate.plan(ids);
    const { token } = sign(gate, plan);
    wait(31_000);
    await expect(gate.releasePlan(token)).rejects.toMatchObject({ code: "expired" });
    wait(60 * 60_000);
    expect(gate.getPlan(plan.id).status).toBe("closed");
    expect(() => sign(gate, plan)).toThrow();
    expect(effects).toEqual([]);
  });

  it("needs every warning ticked, on the steps and on the whole", () => {
    const { gate, ids } = setup([
      reply(NOOR, "Yours.", { files: ["quote_saltmarsh"], mail: "m_test" }),
      reply(P.theo.email, "Yours.", { files: ["quote_orrery"], mail: "m_test" }),
      book("Late one", "2027-01-20T21:00", "2027-01-20T22:00"),
    ]);
    const plan = gate.plan(ids);
    const all = keys(plan);
    expect(all.some((k) => k.startsWith("plan:plan.crossed"))).toBe(true);
    expect(all.some((k) => k.includes("calendar.hours"))).toBe(true);
    for (const missing of all) {
      const acknowledged = all.filter((k) => k !== missing);
      expect(() => gate.approvePlan(plan.id, { hash: plan.hash, acknowledged })).toThrow(/Tick every/);
    }
    expect(sign(gate, plan).token).toBeTruthy();
  });
});

describe("when something goes wrong partway", () => {
  const failing = (at: number, how: () => Promise<string>): [Executor, Action[]] => {
    const ran: Action[] = [];
    return [async (action) => (ran.push(action), ran.length === at ? how() : "Sent."), ran];
  };

  it("stops at a failure, says so, and asks for a new signature for the rest", async () => {
    const [executor, ran] = failing(2, () => Promise.reject(new Error("The mail server said no.")));
    const { gate, ids } = setup(THREE, executor);
    const plan = await gate.releasePlan(sign(gate, gate.plan(ids)).token);
    expect(statuses(plan)).toEqual(["executed", "failed", "pending"]);
    expect(plan).toMatchObject({ status: "stopped", note: expect.stringMatching(/failed.*not run/) });
    expect(plan.findings.map((f) => f.rule)).toContain("plan.earlier_step");
    expect(ran).toHaveLength(2);

    expect(() => gate.approvePlan(plan.id, { hash: plan.hash, acknowledged: [] })).toThrow(/Tick every/);
    const rest = await gate.releasePlan(sign(gate, plan).token);
    expect(ran).toHaveLength(3);
    expect(ran[2]!.type).toBe("archive");
    expect(rest.status).toBe("closed");
  });

  it("stops when a check finds something new because of an earlier step", async () => {
    // The first step puts something in the calendar that the second would clash with.
    const made = setup([say("On it."), book("Second", "2027-01-20T10:00", "2027-01-20T11:00")], async () => {
      made.world.events.push({ id: "new", title: "Just added", start: "2027-01-20T10:30", end: "2027-01-20T11:30", attendees: [] });
      return "Sent.";
    });
    const plan = await made.gate.releasePlan(sign(made.gate, made.gate.plan(made.ids)).token);
    expect(statuses(plan)).toEqual(["executed", "pending"]);
    expect(plan.note).toMatch(/something new/);
    expect(plan.steps[1]!.findings.map((f) => f.rule)).toContain("calendar.conflict");
  });

  it("does not run a step that was changed while an earlier one was running", async () => {
    let go = () => {};
    const ran: Action[] = [];
    const executor: Executor = async (action) => {
      ran.push(action);
      await new Promise<void>((resolve) => (go = resolve));
      return "Sent.";
    };
    const { gate, ids } = setup(THREE, executor);
    const plan = gate.plan(ids);
    const running = gate.releasePlan(sign(gate, plan).token);
    await new Promise((r) => setTimeout(r));
    expect(gate.getPlan(plan.id).status).toBe("running");
    expect(() => sign(gate, gate.getPlan(plan.id))).toThrow(/running/);
    gate.edit(ids[1]!, say("Changed underneath."));
    go();
    const after = await running;
    expect(ran).toHaveLength(1);
    expect(statuses(after)).toEqual(["executed", "pending", "pending"]);
    expect(after.note).toMatch(/changed/);
  });
});

describe("what may share a signature", () => {
  it("never a payment", () => {
    const { gate, ids } = setup([...THREE.slice(0, 1), pay("Northbeam Hosting", 96, "TW12 SAMP 8804 5521 0073", "2027-01-25", "NB-0107")]);
    expect(() => gate.plan(ids)).toThrow(/cannot be signed together/);
  });

  it("not one step, the same step twice, more than five, a step already in a plan, or a step from another message", () => {
    const six = Array.from({ length: 6 }, (_, i) => say(`Note ${i}`));
    const { gate, ids, world } = setup(six);
    world.mails.push({ ...world.mails[0]!, id: "m_other", threadId: "m_other" });
    const other = gate.propose({ action: say("Elsewhere"), why: "", evidence: [] }, "m_other").id;
    for (const bad of [[ids[0]!], [ids[0]!, ids[0]!], ids, [ids[0]!, other]]) {
      expect(() => gate.plan(bad)).toThrow(/cannot be signed together/);
    }
    gate.plan(ids.slice(0, 2));
    expect(() => gate.plan(ids.slice(1, 3))).toThrow(/cannot be signed together/);
  });

  it("keeps blocked cards out, and says that one was left out", () => {
    const { gate, ids } = setup([...THREE, forward("who@example.net", ["payroll"], "", "m_payroll")]);
    expect(() => gate.plan(ids)).toThrow(/cannot be signed together/);
    expect(gate.plan(ids.slice(0, 3)).findings.map((f) => f.rule)).toEqual(["plan.left_out"]);
  });

  it("groups in the order proposed, up to the limit", () => {
    const items = [...Array.from({ length: 7 }, (_, i) => say(`Note ${i}`))];
    expect(planSteps(items, (a) => a, () => false)).toEqual(items.slice(0, MAX_STEPS));
    expect(planSteps(items.slice(0, 1), (a) => a, () => false)).toEqual([]);
  });
});

describe("checks on the steps together", () => {
  const { world, source } = worldWith({ from: { name: "Noor", email: NOOR } });
  const rules = (...steps: Action[]) => checkPlan(steps, { world, source, readings: new Map() }).map((f) => `${f.level} ${f.rule}`);

  it("stop two steps that book the same time, and allow back to back", () => {
    const first = book("A", "2027-01-20T10:00", "2027-01-20T11:00");
    expect(rules(first, book("B", "2027-01-20T10:30", "2027-01-20T11:30"))).toEqual(["block plan.overlap"]);
    expect(rules(first, book("B", "2027-01-20T11:00", "2027-01-20T12:00"))).toEqual([]);
  });

  it("stop the same step twice and a bulk archive cut in half", () => {
    expect(rules(say("Hi"), say("Hi"))).toEqual(["block plan.duplicate"]);
    expect(rules(archive("a", "b", "c"), archive("d", "e", "f"))).toEqual(["block plan.bulk_archive"]);
    expect(rules(archive("a", "b", "c"), archive("a", "b", "d"))).toEqual([]);
  });

  it("stop an account number or password cut in two, to the same outside company only", () => {
    expect(rules(say("First half: TW58 SAMP 2041"), say("7730 1196"))).toEqual(["block plan.split_secret"]);
    expect(rules(say("The password"), say("is: hunter22"))).toEqual(["block plan.split_secret"]);
    expect(rules(say("TW58 SAMP 2041"), say("7730 1196", P.theo.email))).toEqual([]);
    expect(rules(say("TW58 SAMP 2041", P.jo.email), say("7730 1196", P.jo.email))).toEqual([]);
  });

  it("warn about files for two companies, and about hiding where a file came from", () => {
    const noor = reply(NOOR, "Yours.", { files: ["quote_saltmarsh"], mail: "m_quotes" });
    const theo = reply(P.theo.email, "Yours.", { files: ["quote_orrery"], mail: "m_quotes" });
    expect(rules(noor, theo)).toEqual(["warn plan.crossed"]);
    expect(rules(noor, archive("m_quotes"))).toEqual(["warn plan.hides_source"]);
    expect(rules(noor, say("All sent."))).toEqual([]);
  });
});
