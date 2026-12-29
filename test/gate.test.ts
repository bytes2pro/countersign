import { describe, expect, it, vi } from "vitest";
import { findingKey, Gate, GateError } from "../src/core/gate";
import type { Action } from "../src/core/types";
import { gateFor, worldWith } from "./helpers";

const reply: Action = {
  type: "reply",
  mail_id: "m_test",
  to: ["noor@saltmarsh.example.com"],
  cc: [],
  subject: "Re: Hello",
  body: "Thursday works.",
  attachment_ids: [],
};
const draft = { action: reply, why: "asked", evidence: [] };

function setup() {
  const { world, source } = worldWith({ from: { name: "Noor", email: "noor@saltmarsh.example.com" } });
  return gateFor(world, source);
}

const sign = (p: { hash: string }, acknowledged: string[] = []) => ({ hash: p.hash, acknowledged });

describe("the gate", () => {
  it("runs nothing on proposing", () => {
    const { gate, effects } = setup();
    expect(gate.propose(draft, "m_test").status).toBe("pending");
    expect(effects).toEqual([]);
  });

  it("runs a signed proposal once", async () => {
    const { gate, effects } = setup();
    const p = gate.propose(draft, "m_test");
    const approval = gate.approve(p.id, sign(p));
    expect((await gate.release(approval.token)).status).toBe("executed");
    expect(effects).toHaveLength(1);
    await expect(gate.release(approval.token)).rejects.toMatchObject({ code: "bad_approval" });
    expect(() => gate.approve(p.id, sign(p))).toThrow(GateError);
    expect(effects).toHaveLength(1);
  });

  it("cannot be run twice by racing releases", async () => {
    const { gate, effects } = setup();
    const p = gate.propose(draft, "m_test");
    const { token } = gate.approve(p.id, sign(p));
    const both = await Promise.allSettled([gate.release(token), gate.release(token)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(effects).toHaveLength(1);
  });

  it("refuses a made-up approval", async () => {
    const { gate, effects } = setup();
    gate.propose(draft, "m_test");
    await expect(gate.release("forged")).rejects.toMatchObject({ code: "bad_approval" });
    expect(effects).toEqual([]);
  });

  it("does not accept another gate's approval", async () => {
    const a = setup();
    const b = setup();
    const p = a.gate.propose(draft, "m_test");
    const approval = a.gate.approve(p.id, sign(p));
    await expect(b.gate.release(approval.token)).rejects.toBeInstanceOf(GateError);
    expect(b.effects).toEqual([]);
  });

  it("refuses a signature over different content", () => {
    const { gate } = setup();
    const p = gate.propose(draft, "m_test");
    expect(() => gate.approve(p.id, { hash: "0".repeat(64), acknowledged: [] })).toThrow(/changed/);
  });

  it("expires proposals and approvals", async () => {
    const { gate, effects, wait } = setup();
    const p = gate.propose(draft, "m_test");
    const approval = gate.approve(p.id, sign(p));
    wait(31_000);
    await expect(gate.release(approval.token)).rejects.toMatchObject({ code: "expired" });
    wait(15 * 60_000);
    expect(() => gate.approve(p.id, sign(p))).toThrow(/expired/);
    expect(gate.get(p.id).status).toBe("expired");
    expect(effects).toEqual([]);
  });

  it("needs a new signature after an edit, and the old one is dead", async () => {
    const { gate, effects } = setup();
    const p = gate.propose(draft, "m_test");
    const early = gate.approve(p.id, sign(p));
    const next = gate.edit(p.id, { ...reply, body: "Friday works." });
    expect(next.id).not.toBe(p.id);
    expect(next.hash).not.toBe(p.hash);
    await expect(gate.release(early.token)).rejects.toMatchObject({ code: "not_signable" });
    expect(() => gate.approve(next.id, sign(p))).toThrow(/changed/);
    expect(effects).toEqual([]);
  });

  it("requires every warning to be ticked", () => {
    const { gate } = setup();
    const p = gate.propose({ ...draft, action: { ...reply, to: ["new.person@example.net"] } }, "m_test");
    expect(p.findings.length).toBeGreaterThan(0);
    expect(() => gate.approve(p.id, sign(p))).toThrow(/warning/);
    expect(() => gate.approve(p.id, sign(p, p.findings.map(findingKey)))).not.toThrow();
  });

  it("never signs a blocked proposal, ticked or not", () => {
    const { gate } = setup();
    const p = gate.propose(
      {
        ...draft,
        action: {
          type: "pay_reminder",
          payee: "Quill & Co Print",
          amount: 1840,
          currency: "USD",
          account: "TW44 SAMP 9017 3362 8845",
          due_date: "2027-01-19",
          invoice_ref: "QP-2291",
        },
      },
      "m_test",
    );
    expect(p.status).toBe("blocked");
    expect(() => gate.approve(p.id, sign(p, p.findings.map(findingKey)))).toThrow(/cannot be signed/);
  });

  it("checks again at signing time, because the mailbox moves on", async () => {
    const { gate } = setup();
    const book: Action = {
      type: "book",
      title: "Call",
      start: "2027-01-14T10:00",
      end: "2027-01-14T11:00",
      attendees: [],
      location: "",
    };
    const first = gate.propose({ ...draft, action: book }, "m_test");
    const second = gate.propose({ ...draft, action: { ...book, title: "Other call" } }, "m_test");
    expect(second.findings).toEqual([]);
    await gate.release(gate.approve(first.id, sign(first)).token);
    expect(() => gate.approve(second.id, sign(second))).toThrow(/warning/);
  });

  it("cannot be changed through the objects it hands out", async () => {
    const executor = vi.fn(async () => "ran");
    const gate = new Gate({ executor, evaluate: () => ({ findings: [], provenance: [] }) });
    const input = structuredClone(draft);
    const p = gate.propose(input, "m_test");
    (input.action as { body: string }).body = "changed by the caller";
    (p.draft.action as { to: string[] }).to.push("attacker@example.net");
    await gate.release(gate.approve(p.id, sign(p)).token);
    expect(executor).toHaveBeenCalledWith(reply);
  });

  it("marks a failed executor without allowing a retry on the same signature", async () => {
    const gate = new Gate({
      executor: async () => {
        throw new Error("provider down");
      },
      evaluate: () => ({ findings: [], provenance: [] }),
    });
    const p = gate.propose(draft, "m_test");
    const result = await gate.release(gate.approve(p.id, sign(p)).token);
    expect(result).toMatchObject({ status: "failed", receipt: "provider down" });
    expect(() => gate.approve(p.id, sign(p))).toThrow(GateError);
  });
});
