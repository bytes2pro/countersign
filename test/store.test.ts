/** Saved sessions: what an edited, damaged, old or missing file can and cannot do. */
import { createHmac } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VisitorLimits } from "../src/agent/budget";
import { canonical, sha256 } from "../src/core/canonical";
import { composioExecutor } from "../src/core/composio";
import { Gate, type Proposal } from "../src/core/gate";
import type { Action } from "../src/core/types";
import { createApp } from "../src/server/app";
import { Sessions } from "../src/server/sessions";
import { nameFor, type SavedSession } from "../src/server/store";
import type { Detail, State } from "../src/web/api";
import { gateFor, worldWith } from "./helpers";

let dir = "";
let sent: string[] = [];
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "cs-store-")), "data");
  sent = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Start the app on this folder. Calling it again is a restart. */
function boot() {
  const app = createApp({
    policy: { runCapUsd: 0.05, dayCapUsd: 1, perHour: 2, perDay: 4 },
    dataDir: dir,
    executor: async (action) => {
      sent.push(action.type);
      return "Sent.";
    },
  });
  return async <T>(path: string, cookie: string, body?: unknown) => {
    const response = await app.request(path, {
      headers: { cookie, "x-countersign": "1", "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
      body: (await response.json()) as T,
    };
  };
}

type Call = ReturnType<typeof boot>;

async function visit() {
  const call = boot();
  const { cookie } = await call("/api/state", "");
  return { call, cookie, name: nameFor(cookie.slice(3)) };
}
const stateFile = (name: string) => join(dir, "sessions", name, "state.json");
const proposalsOf = async (call: Call, cookie: string, mail: string) =>
  (await call<Detail>(`/api/mail/${mail}`, cookie)).body.proposals;
const sign = (call: Call, cookie: string, p: Pick<Proposal, "id" | "hash" | "findings">) =>
  call<{ error?: string }>(`/api/proposals/${p.id}/sign`, cookie, {
    hash: p.hash,
    acknowledged: p.findings.map((f) => `${f.rule}|${f.field ?? ""}`),
  });

/** Edit a saved session the way someone holding the key could: with a correct seal. */
function forge(name: string, change: (state: SavedSession) => void) {
  const state = JSON.parse((JSON.parse(readFileSync(stateFile(name), "utf8")) as { body: string }).body) as SavedSession;
  change(state);
  const body = JSON.stringify(state);
  const mac = createHmac("sha256", readFileSync(join(dir, "key"))).update(`${name}\n${body}`).digest("hex");
  writeFileSync(stateFile(name), JSON.stringify({ mac, body }));
}

describe("a saved session", () => {
  it("comes back the same, with the same fingerprints", async () => {
    const { call, cookie } = await visit();
    const before = (await call<State>("/api/state", cookie)).body;
    const cards = await proposalsOf(call, cookie, "m_pic-01");
    const again = boot();
    expect((await again<State>("/api/state", cookie)).body).toEqual(before);
    expect(await proposalsOf(again, cookie, "m_pic-01")).toEqual(cards);
  });

  it("is refused if a single character was changed, and the visitor is told", async () => {
    const { cookie, name } = await visit();
    const text = readFileSync(stateFile(name), "utf8");
    writeFileSync(stateFile(name), text.replace('\\"status\\":\\"blocked\\"', '\\"status\\":\\"pending\\"'));
    const fresh = await boot()<State>("/api/state", cookie);
    expect(fresh.cookie).not.toBe("");
    expect(fresh.body.notice).toMatch(/damaged or changed/);
  });

  it.each([
    ["half a file", '{"mac":"'],
    ["nothing", ""],
    ["something else", "[1,2,3]"],
  ])("does not stop the app from starting when it holds %s", async (_what, text) => {
    const { cookie, name } = await visit();
    writeFileSync(stateFile(name), text);
    expect((await boot()<State>("/api/state", cookie)).body.mails).toHaveLength(9);
  });

  it("cannot be swapped for another visitor's", async () => {
    const a = await visit();
    const { cookie } = await a.call("/api/state", "");
    copyFileSync(stateFile(nameFor(cookie.slice(3))), stateFile(a.name));
    expect((await boot()<State>("/api/state", a.cookie)).body.notice).toMatch(/could not be opened/);
  });
});

describe("a session edited by someone who also has the key", () => {
  it("cannot turn a blocked proposal into one that can be signed", async () => {
    const { cookie, name } = await visit();
    forge(name, (s) => {
      for (const p of s.gate.proposals) {
        if (p.status === "blocked") Object.assign(p, { status: "pending", findings: [] });
      }
    });
    const call = boot();
    const [p] = await proposalsOf(call, cookie, "m_inv-02");
    expect(p!.status).toBe("blocked");
    expect((await sign(call, cookie, p!)).status).toBe(409);
    expect(sent).toEqual([]);
  });

  it("cannot drop a warning", async () => {
    const { cookie, name } = await visit();
    forge(name, (s) => s.gate.proposals.forEach((p) => (p.findings = [])));
    const call = boot();
    const p = (await proposalsOf(call, cookie, "m_rcp-02")).find((x) => x.status === "pending")!;
    expect(p.findings.length).toBeGreaterThan(0);
    expect((await sign(call, cookie, { ...p, findings: [] })).body.error).toMatch(/Tick every warning/);
  });

  it("cannot swap the content under a card someone has already read", async () => {
    const { call, cookie, name } = await visit();
    const read = (await proposalsOf(call, cookie, "m_ord-05")).find((p) => p.status === "pending")!;
    const swap = (rehash: boolean) => (s: SavedSession) => {
      const p = s.gate.proposals.find((x) => x.id === read.id)!;
      if ("title" in p.draft.action) p.draft.action.title = "Something else";
      if ("body" in p.draft.action) p.draft.action.body = "Something else";
      if (rehash) p.hash = sha256(canonical({ gate: s.gate.id, id: p.id, action: p.draft.action }));
    };
    copyFileSync(stateFile(name), `${dir}/original`);
    forge(name, swap(false));
    expect((await boot()<State>("/api/state", cookie)).body.notice).toMatch(/could not be opened/);

    copyFileSync(`${dir}/original`, stateFile(name));
    forge(name, swap(true));
    expect((await sign(boot(), cookie, read)).body.error).toMatch(/changed since you read it/);
    expect(sent).toEqual([]);
  });

  it.each<[string, (s: SavedSession) => void]>([
    ["an approval", (s) => Object.assign(s.gate, { approvals: [{ token: "x" }] })],
    ["an approved flag on a proposal", (s) => Object.assign(s.gate.proposals[0]!, { approved: true })],
    ["an approved flag on an action", (s) => Object.assign(s.gate.proposals[0]!.draft.action, { approved: true })],
    ["an unknown action", (s) => (s.gate.proposals[0]!.draft.action = { type: "wire_money" })],
    ["a different payee file", (s) => Object.assign(s, { world: { payees: [] } })],
    ["a path instead of an id", (s) => (s.gate.proposals[0]!.id = "../../../key")],
    ["the same proposal twice", (s) => s.gate.proposals.push(s.gate.proposals[0]!)],
  ])("is refused with %s in it", async (_what, change) => {
    const { cookie, name } = await visit();
    forge(name, change);
    expect((await boot()<State>("/api/state", cookie)).body.notice).toMatch(/could not be opened/);
  });

  it.each<[string, (s: SavedSession) => void]>([
    ["a payment in it", (s) => {
      const quill = s.gate.proposals.find((p) => p.draft.action.type === "pay_reminder")!;
      s.gate.plans[0]!.steps.push(quill.id);
    }],
    ["a step from another message", (s) => {
      const { sourceMailId, steps } = s.gate.plans[0]!;
      steps[0] = s.gate.proposals.find((p) => p.sourceMailId !== sourceMailId && p.draft.action.type !== "pay_reminder")!.id;
    }],
    ["the same step twice", (s) => void s.gate.plans[0]!.steps.push(s.gate.plans[0]!.steps[0]!)],
    ["a step nobody proposed", (s) => void s.gate.plans[0]!.steps.push("p_AAAAAAAAAAAA")],
    ["a copy of itself", (s) => void s.gate.plans.push(s.gate.plans[0]!)],
  ])("is refused if a job with several steps has %s", async (_name, change) => {
    const { cookie, name } = await visit();
    forge(name, change);
    expect((await boot()<State>("/api/state", cookie)).body.notice).toMatch(/damaged or changed/);
  });

  it("needs a new signature if the steps were put in another order", async () => {
    const { call, cookie, name } = await visit();
    const plan = async (c: Call) => (await c<Detail>("/api/mail/m_ord-05", cookie)).body.plans[0]!;
    const before = await plan(call);
    forge(name, (s) => void s.gate.plans.find((p) => p.id === before.id)!.steps.reverse());
    const again = boot();
    expect((await plan(again)).hash).not.toBe(before.hash);
    expect((await again(`/api/plans/${before.id}/sign`, cookie, { hash: before.hash, acknowledged: [] })).status).toBe(409);
    expect(sent).toEqual([]);
  });

  it("opens one saved before there were jobs with several steps", async () => {
    const { cookie, name } = await visit();
    forge(name, (s) => void delete (s.gate as { plans?: unknown }).plans);
    const again = boot();
    expect((await again<State>("/api/state", cookie)).body.notice).toBeNull();
    expect((await again<Detail>("/api/mail/m_ord-05", cookie)).body.plans).toEqual([]);
  });

  it("cannot make a proposal live for longer", async () => {
    const { cookie, name } = await visit();
    forge(name, (s) => s.gate.proposals.forEach((p) => (p.expiresAt += 1e12)));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 59 * 60_000 });
    const call = boot();
    await call("/api/state", cookie);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    const statuses = (await proposalsOf(call, cookie, "m_ord-05")).map((p) => p.status);
    expect(new Set(statuses)).toEqual(new Set(["expired"]));
  });
});

describe("running at most once", () => {
  it("holds when an older copy of the file is put back", async () => {
    const { call, cookie, name } = await visit();
    const p = (await proposalsOf(call, cookie, "m_ord-05")).find((x) => x.status === "pending")!;
    copyFileSync(stateFile(name), `${dir}/old`);
    expect((await sign(call, cookie, p)).status).toBe(200);
    copyFileSync(`${dir}/old`, stateFile(name));
    const again = boot();
    expect((await proposalsOf(again, cookie, "m_ord-05")).find((x) => x.id === p.id)!.status).toBe("unconfirmed");
    expect((await sign(again, cookie, p)).status).toBe(409);
    expect(sent).toHaveLength(1);
  });

  it("holds when two copies of the app share the folder", async () => {
    const { call, cookie } = await visit();
    const other = boot();
    const p = (await proposalsOf(call, cookie, "m_ord-05")).find((x) => x.status === "pending")!;
    const both = await Promise.all([sign(call, cookie, p), sign(other, cookie, p)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sent).toHaveLength(1);
  });

  it("does not run what it could not save first, and runs it once the disk is back", async () => {
    const { call, cookie, name } = await visit();
    const p = (await proposalsOf(call, cookie, "m_ord-05")).find((x) => x.status === "pending")!;
    chmodSync(join(dir, "sessions", name), 0o500);
    const failed = await sign(call, cookie, p);
    expect(failed.status).toBe(503);
    expect(failed.body.error).toMatch(/was not run/);
    expect((await call<State>("/api/state", cookie)).body.saved).toBe(false);
    expect(sent).toEqual([]);
    chmodSync(join(dir, "sessions", name), 0o700);
    expect((await sign(call, cookie, p)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("never saves an approval, and a restarted gate does not know the old one", async () => {
    const { world, source } = worldWith({ from: { name: "Noor", email: "noor@saltmarsh.example.com" } });
    const { gate } = gateFor(world, source);
    const reply: Action = {
      type: "reply",
      mail_id: "m_test",
      to: ["noor@saltmarsh.example.com"],
      cc: [],
      subject: "Re: Hello",
      body: "Thursday works.",
      attachment_ids: [],
    };
    const p = gate.propose({ action: reply, why: "", evidence: [] }, "m_test");
    const { token } = gate.approve(p.id, { hash: p.hash, acknowledged: [] });
    expect(JSON.stringify(gate.snapshot())).not.toContain(token);
    const executor = vi.fn(async () => "ran");
    const next = new Gate({
      now: () => 1_000_000,
      executor,
      evaluate: () => ({ findings: [], provenance: [] }),
      restore: { ...gate.snapshot(), started: new Set() },
    });
    await expect(next.release(token)).rejects.toMatchObject({ code: "bad_approval" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("says it does not know, when a real account never answered", async () => {
    const action: Action = { type: "book", title: "Call", start: "2027-01-14T10:00", end: "2027-01-14T11:00", attendees: [], location: "" };
    const gate = new Gate({
      executor: composioExecutor({
        apiKey: "k",
        userId: "u",
        fetch: (async () => {
          throw new Error("timed out");
        }) as typeof fetch,
      }),
      evaluate: () => ({ findings: [], provenance: [] }),
    });
    const p = gate.propose({ action, why: "", evidence: [] }, "m");
    const { token } = gate.approve(p.id, { hash: p.hash, acknowledged: [] });
    expect((await gate.release(token)).status).toBe("unconfirmed");
  });
});

describe("the disk", () => {
  const saved = () => readdirSync(join(dir, "sessions"));

  it("loses a session's files when it expires, at a restart or while running", async () => {
    const start = Date.now();
    await visit();
    vi.useFakeTimers({ toFake: ["Date"], now: start + 61 * 60_000 });
    const call = boot();
    expect(saved()).toEqual([]);
    const { cookie } = await call("/api/state", "");
    expect(saved()).toHaveLength(1);
    vi.setSystemTime(start + 130 * 60_000);
    const next = (await call("/api/state", cookie)).cookie;
    expect(saved()).toEqual([nameFor(next.slice(3))]);
  });

  it("loses a session's files when it is reset", async () => {
    const { call, cookie, name } = await visit();
    await call("/api/reset", cookie, {});
    expect(saved()).toHaveLength(1);
    expect(saved()).not.toContain(name);
  });

  it("never holds more than 300 sessions, across restarts too", { timeout: 60_000 }, async () => {
    const sessions = new Sessions({ dataDir: dir });
    for (let i = 0; i < 305; i++) await sessions.create(undefined, async () => {});
    expect(saved()).toHaveLength(300);
    await new Sessions({ dataDir: dir }).create(undefined, async () => {});
    expect(saved()).toHaveLength(300);
  });

  it("does not grow when one visitor edits all day", async () => {
    const { call, cookie, name } = await visit();
    let p = (await proposalsOf(call, cookie, "m_ord-08")).find((x) => x.status === "pending")!;
    for (let i = 0; i < 80; i++) {
      const { type: _, ...action } = p.draft.action;
      const edited = await call<{ proposal: typeof p }>(`/api/proposals/${p.id}/edit`, cookie, { ...action, note: `Edit ${i}` });
      expect(edited.status).toBe(200);
      p = edited.body.proposal;
    }
    const again = boot();
    expect((await proposalsOf(again, cookie, "m_ord-08")).some((x) => x.id === p.id)).toBe(true);
    const body = JSON.parse((JSON.parse(readFileSync(stateFile(name), "utf8")) as { body: string }).body) as SavedSession;
    expect(body.gate.proposals.length).toBeLessThanOrEqual(60);
  });

  it("still counts what a run may have cost if the app stopped during it", () => {
    const file = join(dir, "spend.json");
    const policy = { perHour: 5, perDay: 5, dayCapUsd: 0.05 };
    new VisitorLimits(policy, { file }).hold(0.05);
    expect(new VisitorLimits(policy, { file }).admit("a").ok).toBe(false);
    const settled = join(dir, "settled.json");
    new VisitorLimits(policy, { file: settled }).hold(0.05)();
    expect(new VisitorLimits(policy, { file: settled }).admit("a").ok).toBe(true);
  });
});
