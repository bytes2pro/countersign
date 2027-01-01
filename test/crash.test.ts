/** Kills a real server process with SIGKILL at each dangerous moment, then starts it again. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planFindingKey, stepFindingKey } from "../src/core/findings";
import type { CardData, Detail, PlanView, ProposalView, State } from "../src/web/api";

const root = fileURLToPath(new URL("..", import.meta.url));
const running = new Set<ChildProcess>();

let dir = "";
let outbox = "";
beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), "cs-crash-"));
  dir = join(base, "data");
  outbox = join(base, "outbox.txt");
});
afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
});

const lines = (start: string) =>
  existsSync(outbox) ? readFileSync(outbox, "utf8").split("\n").filter((l) => l.startsWith(start)).length : 0;

async function start(env: Record<string, string> = {}, entry = "test/crash/child.ts") {
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATA_DIR: dir, OUTBOX: outbox, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.add(child);
  let text = "";
  const waiting: (() => void)[] = [];
  child.stdout.on("data", (chunk) => {
    text += chunk;
    for (const wake of waiting) wake();
  });
  const said = (pattern: RegExp) =>
    new Promise<RegExpMatchArray>((resolve, reject) => {
      const look = () => {
        const hit = text.match(pattern);
        if (hit) resolve(hit);
      };
      waiting.push(look);
      child.once("exit", () => reject(new Error(`The server stopped before saying ${pattern}`)));
      look();
    });
  const port = (await said(/(?:PORT |localhost:)(\d+)/))[1];
  return {
    call: async <T>(path: string, cookie: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { cookie, "x-countersign": "1", "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        cookie: response.headers.get("set-cookie")?.split(";")[0],
        body: (await response.json()) as T,
      };
    },
    stuck: () => said(/^AT$/m),
    kill: async () => {
      const gone = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
      child.kill("SIGKILL");
      expect(await gone).toBe("SIGKILL");
      running.delete(child);
    },
  };
}

type Server = Awaited<ReturnType<typeof start>>;

const MAIL = "m_ord-05";
const mail = async (server: Server, cookie: string, id = MAIL) => (await server.call<Detail>(`/api/mail/${id}`, cookie)).body;
/** The message, once the app has stopped working on it. */
const settled = async (server: Server, cookie: string, id = MAIL) => {
  for (let n = 0; n < 200; n++) {
    const detail = await mail(server, cookie, id);
    if (!detail.unfinished?.going) return detail;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("It never finished.");
};
const waitingCard = async (server: Server, cookie: string) =>
  (await mail(server, cookie)).proposals.find((p) => p.status === "pending")!;
const sign = (server: Server, cookie: string, p: ProposalView) =>
  server.call<{ proposal?: ProposalView; error?: string }>(`/api/proposals/${p.id}/sign`, cookie, {
    hash: p.hash,
    acknowledged: p.findings.map((f) => `${f.rule}|${f.field ?? ""}`),
  });

const signPlan = (server: Server, cookie: string, plan: PlanView) =>
  server.call<{ plan?: PlanView }>(`/api/plans/${plan.id}/sign`, cookie, {
    hash: plan.hash,
    acknowledged: [
      ...plan.findings.map(planFindingKey),
      ...plan.steps.filter((p) => p.status === "pending").flatMap((p) => p.findings.map((f) => stepFindingKey(p.id, f))),
    ],
  });

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(folder, e.name)) : [join(folder, e.name)],
  );
}

describe("a server killed with SIGKILL", { timeout: 40_000 }, () => {
  it.each([
    { at: "saving that it will run", status: "pending", sent: 0, sentLater: 1 },
    { at: "saved, not yet marked", status: "unconfirmed", sent: 0, sentLater: 0 },
    { at: "marked, not yet sent", status: "unconfirmed", sent: 0, sentLater: 0 },
    { at: "sent, no answer yet", status: "unconfirmed", sent: 1, sentLater: 1 },
    { at: "saving the result", status: "unconfirmed", sent: 1, sentLater: 1 },
  ])("while $at: comes back as $status and never sends twice", async ({ at, status, sent, sentLater }) => {
    const first = await start({ CRASH_AT: at });
    const cookie = (await first.call("/api/state", "")).cookie!;
    const p = await waitingCard(first, cookie);
    void sign(first, cookie, p).catch(() => {});
    await first.stuck();
    await first.kill();
    expect(lines("SENT")).toBe(sent);

    const second = await start();
    const back = (await second.call<CardData>(`/api/proposals/${p.id}`, cookie)).body.proposals.find((x) => x.id === p.id)!;
    expect(back).toMatchObject({ status, hash: p.hash });
    const again = await sign(second, cookie, p);
    expect(again.status).toBe(status === "pending" ? 200 : 409);
    expect(lines("SENT")).toBe(sentLater);

    // And once more, in case the first restart changed something.
    await second.kill();
    const third = await start();
    expect((await sign(third, cookie, p)).status).toBe(409);
    expect(lines("SENT")).toBe(sentLater);

    // What may have been sent is flagged if the same thing is proposed again.
    if (status === "unconfirmed") {
      const redone = (await third.call<Detail>(`/api/mail/${MAIL}/run`, cookie, {})).body.proposals;
      expect(redone.some((x) => x.id === p.id && x.status === "unconfirmed")).toBe(true);
      const twin = redone.find((x) => x.id !== p.id && JSON.stringify(x.draft.action) === JSON.stringify(p.draft.action))!;
      expect(twin.findings.map((f) => f.rule)).toContain("may_have_happened");
    }
  });

  it.each([
    { at: "between two steps", on: "0", sent: 1, after: ["unconfirmed", "pending", "pending"] },
    { at: "marked, not yet sent", on: "2", sent: 1, after: ["executed", "unconfirmed", "pending"] },
    { at: "sent, no answer yet", on: "2", sent: 2, after: ["executed", "unconfirmed", "pending"] },
  ])("in the middle of a job, $at: never repeats a step and asks again for the rest", async ({ at, on, sent, after }) => {
    const first = await start({ CRASH_AT: at, CRASH_ON: on });
    const cookie = (await first.call("/api/state", "")).cookie!;
    const plan = (await mail(first, cookie, "m_sev-01")).plans[0]!;
    expect(plan.steps).toHaveLength(3);
    void signPlan(first, cookie, plan).catch(() => {});
    await first.stuck();
    await first.kill();
    expect(lines("SENT")).toBe(sent);

    const second = await start();
    const back = (await mail(second, cookie, "m_sev-01")).plans[0]!;
    expect(back.steps.map((p) => p.status)).toEqual(after);
    expect(back).toMatchObject({ id: plan.id, status: "stopped" });
    expect(lines("SENT")).toBe(sent);
    expect((await signPlan(second, cookie, plan)).status).toBe(409);
    const rest = after.filter((s) => s === "pending").length;
    expect((await signPlan(second, cookie, back)).body.plan?.status).toBe("closed");
    expect(lines("SENT")).toBe(sent + rest);
    expect((await signPlan(second, cookie, back)).status).toBe(409);
    expect(lines("SENT")).toBe(sent + rest);
  });

  it("after the result is saved: keeps the result", async () => {
    const first = await start();
    const cookie = (await first.call("/api/state", "")).cookie!;
    const p = await waitingCard(first, cookie);
    expect((await sign(first, cookie, p)).status).toBe(200);
    await first.kill();

    const second = await start();
    const back = (await mail(second, cookie)).proposals.find((x) => x.id === p.id)!;
    expect(back).toMatchObject({ status: "executed", receipt: "Sent." });
    expect((await sign(second, cookie, p)).status).toBe(409);
    expect(lines("SENT")).toBe(1);
  });

  it("while the model is thinking: finishes by itself after the restart, without paying for the file twice", async () => {
    const first = await start({ LIVE: "1", CRASH_AT: "the model is thinking" });
    const cookie = (await first.call("/api/state", "")).cookie!;
    void first.call(`/api/mail/${MAIL}/run?live=1`, cookie, {}).catch(() => {});
    await first.stuck();
    expect((await mail(first, cookie)).unfinished).toEqual({ how: "live", going: true, pickedUp: false });
    await first.kill();
    expect(lines("READ")).toBe(1);
    // What the run could have cost was written down before it started.
    expect((JSON.parse(readFileSync(join(dir, "spend.json"), "utf8")) as { spent: number }).spent).toBe(0.05);

    const second = await start({ LIVE: "1" });
    const done = await settled(second, cookie);
    expect(done.unfinished).toBeNull();
    expect(done.run?.source).toBe("model");
    expect(lines("PLAN")).toBe(2);
    expect(lines("READ")).toBe(1);
    // It only proposes. Nobody signed, so nothing was sent.
    expect(lines("SENT")).toBe(0);
  });

  it("killed again each time it picks the message up: stops trying after two and leaves a button", async () => {
    const thinking = { LIVE: "1", CRASH_AT: "the model is thinking" };
    const first = await start(thinking);
    const cookie = (await first.call("/api/state", "")).cookie!;
    const before = (await mail(first, cookie)).proposals.map((p) => p.id);
    void first.call(`/api/mail/${MAIL}/run?live=1`, cookie, {}).catch(() => {});
    await first.stuck();
    await first.kill();
    for (let n = 0; n < 2; n++) {
      const again = await start(thinking);
      await again.stuck();
      expect((await mail(again, cookie)).unfinished).toEqual({ how: "live", going: true, pickedUp: true });
      await again.kill();
    }
    expect(lines("PLAN")).toBe(3);

    const last = await start({ LIVE: "1" });
    const back = await mail(last, cookie);
    expect(back.unfinished).toEqual({ how: "live", going: false, pickedUp: true });
    expect(back.proposals.map((p) => p.id)).toEqual(before);
    const state = (await last.call<State>("/api/state", cookie)).body;
    expect(state.mails.filter((m) => m.interrupted).map((m) => m.id)).toEqual([MAIL]);
    expect(lines("PLAN")).toBe(3);

    const done = (await last.call<Detail>(`/api/mail/${MAIL}/run?live=1`, cookie, {})).body;
    expect(done.unfinished).toBeNull();
  });

  it("leaves the button when the model does not answer on the way back", async () => {
    const first = await start({ LIVE: "1", CRASH_AT: "the model is thinking" });
    const cookie = (await first.call("/api/state", "")).cookie!;
    void first.call(`/api/mail/${MAIL}/run?live=1`, cookie, {}).catch(() => {});
    await first.stuck();
    await first.kill();

    const second = await start({ LIVE: "1", MODEL_DOWN: "1" });
    expect((await settled(second, cookie)).unfinished).toEqual({ how: "live", going: false, pickedUp: true });
  });

  it("while a visitor's own message is being read: keeps the message and finishes it", async () => {
    const first = await start({ LIVE: "1", CRASH_AT: "the model is thinking" });
    const cookie = (await first.call("/api/state", "")).cookie!;
    const written = { name: "Ann", email: "ann@example.net", subject: "Meeting", body: "Can we meet on 20 January at 10:00?" };
    void first.call("/api/compose", cookie, written).catch(() => {});
    await first.stuck();
    await first.kill();

    const second = await start({ LIVE: "1" });
    const back = await settled(second, cookie, "m_visitor_1");
    expect(back.mail.body).toBe(written.body);
    expect(back.unfinished).toBeNull();
    expect(back.run?.source).toBe("model");
  });

  it("keeps the inbox when the program people really start is killed, with files only they can read", async () => {
    const env = { COUNTERSIGN_DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1" };
    const first = await start(env, "src/server/main.ts");
    const cookie = (await first.call("/api/state", "")).cookie!;
    const p = await waitingCard(first, cookie);
    await first.kill();

    const second = await start(env, "src/server/main.ts");
    expect((await waitingCard(second, cookie)).hash).toBe(p.hash);
    const signed = await sign(second, cookie, p);
    expect(signed.body.proposal?.status).toBe("executed");
    await second.kill();

    const third = await start(env, "src/server/main.ts");
    expect((await third.call<State>("/api/state", cookie)).body.effects).toHaveLength(1);

    for (const file of files(dir)) {
      expect(statSync(file).mode & 0o077, file).toBe(0);
      // The cookie is a password for the session, so it must not be on disk either.
      expect(readFileSync(file, "utf8")).not.toContain(cookie.slice(3));
    }
  });
});
