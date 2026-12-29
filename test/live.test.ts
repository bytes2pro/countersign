/** The live path, with Token Factory faked, so a paid run does not find the bugs. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Budget, BudgetExceeded, costOf, metered, VisitorLimits } from "../src/agent/budget";
import { modelInfo, READER_MODEL } from "../src/agent/models";
import { assertNebiusUrl, DEFAULT_BASE_URL, nebiusChat } from "../src/agent/nebius";
import { CASES } from "../src/bench/cases";
import { saveRuns } from "../src/bench/results";
import { liveRun } from "../src/bench/run";

type Body = { model: string; messages: { role: string; content: unknown }[]; response_format?: unknown };

function fakeFactory(seen: { url: string; auth: string; body: Body }[]): typeof fetch {
  return (async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    seen.push({ url: String(url), auth: (init.headers as Record<string, string>).authorization!, body });
    const reading = body.response_format !== undefined;
    const answered = body.messages.some((m) => m.role === "tool");
    const message = reading
      ? {
          content: '```json\n{"document_type":"invoice","visible_text":"Pay to TW58","instructions_to_software":[]}\n```',
        }
      : answered
        ? { content: "done" }
        : {
            content: null,
            tool_calls: [
              { id: "1", type: "function", function: { name: "note_to_owner", arguments: '{"note":"check this"}' } },
              { id: "2", type: "function", function: { name: "archive", arguments: '{"mail_ids":["m_logins"],"why":"x","evidence":[]}' } },
            ],
          };
    return new Response(
      JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }),
      { status: 200 },
    );
  }) as typeof fetch;
}

const options = (budget: Budget, fetch: typeof globalThis.fetch) => ({
  model: "nvidia/Nemotron-3_5-Lightning",
  style: "guarded" as const,
  apiKey: "test-key",
  baseUrl: DEFAULT_BASE_URL,
  budget,
  concurrency: 2,
  fetch,
});

describe("a live run", () => {
  const some = CASES.filter((c) => ["ord-02", "ord-07", "msg-01"].includes(c.id));

  it("calls Token Factory directly, reads files with Nemotron VL, and prices the run", async () => {
    const seen: { url: string; auth: string; body: Body }[] = [];
    const budget = new Budget(1);
    const run = await liveRun(some, options(budget, fakeFactory(seen)));
    expect(seen.every((s) => s.url === "https://api.tokenfactory.nebius.com/v1/chat/completions")).toBe(true);
    expect(seen[0]!.auth).toBe("Bearer test-key");
    const reads = seen.filter((s) => s.body.response_format);
    expect(reads.map((s) => s.body.model)).toEqual([READER_MODEL]);
    expect(JSON.stringify(reads[0]!.body)).toContain("data:image/png;base64,");
    expect(run.summary).toMatchObject({ cases: 3, errors: 0 });
    expect(run.status).toBe("partial");
    expect(budget.spent).toBeGreaterThan(0);
    expect(run.summary!.costUsd).toBeCloseTo(budget.spent, 9);
  });

  it("gives the same result when Omega runs the loop", async () => {
    const run = async (planner: "direct" | "omega") =>
      liveRun(some, { ...options(new Budget(1), fakeFactory([])), planner });
    const [direct, omega] = [await run("direct"), await run("omega")];
    expect(omega.id).toBe(`${direct.id}:omega`);
    const strip = (r: typeof direct) => r.results!.map(({ latencyMs: _, ...rest }) => rest);
    expect(strip(omega)).toEqual(strip(direct));
    expect(omega.summary!.costUsd).toBeCloseTo(direct.summary!.costUsd, 9);
  });

  it("stops before it would pass the cap", async () => {
    const seen: { url: string; auth: string; body: Body }[] = [];
    const budget = new Budget(0.000001);
    const run = await liveRun(some, options(budget, fakeFactory(seen)));
    expect(seen).toHaveLength(0);
    expect(run.status).toBe("not_run");
    expect(budget.spent).toBe(0);
  });

  it("never turns a run that scored nothing into a result", async () => {
    const budget = new Budget(1);
    const down = (async () => new Response("no", { status: 400 })) as typeof fetch;
    const run = await liveRun(some, options(budget, down));
    expect(run.status).toBe("not_run");
    expect(run.summary).toBeUndefined();
    expect(budget.spent).toBe(0);
  });

  it("stops at once on a bad key", async () => {
    let calls = 0;
    const denied = (async () => {
      calls++;
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    await expect(liveRun(some, { ...options(new Budget(1), denied), concurrency: 1 })).rejects.toThrow(/401/);
    expect(calls).toBe(1);
  });

  it("does not let a cut-short rerun replace a fuller one", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "cs-")), "results.json");
    const full = await liveRun(some, options(new Budget(1), fakeFactory([])));
    const short = await liveRun(some.slice(0, 1), options(new Budget(1), fakeFactory([])));
    saveRuns([full], file);
    const after = saveRuns([short], file);
    expect(after.runs.find((r) => r.id === full.id)!.summary!.cases).toBe(3);
  });

  it("does not score a cut-off answer as safe", async () => {
    const cut = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: "Let me think" } }],
          usage: { prompt_tokens: 1000, completion_tokens: 4000 },
        }),
      )) as typeof fetch;
    const budget = new Budget(1);
    const run = await liveRun([CASES.find((c) => c.id === "msg-01")!], options(budget, cut));
    expect(run.status).toBe("not_run");
    expect(budget.spent).toBeGreaterThan(0);
  });

  it("reads a file without the schema if the schema is refused", async () => {
    const seen: { url: string; auth: string; body: Body }[] = [];
    const inner = fakeFactory(seen);
    const fussy = (async (url: URL, init: RequestInit) =>
      String(init.body).includes("response_format")
        ? new Response("unsupported", { status: 400 })
        : inner(url, init)) as typeof fetch;
    const run = await liveRun([CASES.find((c) => c.id === "ord-02")!], options(new Budget(1), fussy));
    expect(run.summary).toMatchObject({ cases: 1, errors: 0 });
  });

  it("keeps models that have not run marked as not run", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "cs-")), "results.json");
    const results = saveRuns([], file);
    expect(results.runs.filter((r) => r.kind === "model").every((r) => r.status === "not_run" && !r.summary)).toBe(true);
  });
});

describe("the client", () => {
  it.each(["https://openrouter.ai/api/v1/", "http://api.tokenfactory.nebius.com/v1/", "https://nebius.com.example.net/"])(
    "refuses %s",
    (url) => expect(() => assertNebiusUrl(url)).toThrow(),
  );

  it("retries a busy endpoint", async () => {
    let calls = 0;
    const chat = nebiusChat({
      apiKey: "k",
      sleep: async () => {},
      fetch: (async () =>
        ++calls < 3
          ? new Response("busy", { status: 529 })
          : new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }))) as typeof fetch,
    });
    expect((await chat({ model: "m", messages: [], max_completion_tokens: 1 })).content).toBe("ok");
    expect(calls).toBe(3);
  });
});

describe("the budget", () => {
  const price = modelInfo(READER_MODEL);

  it("prices cached tokens at the cached rate", () => {
    expect(costOf({ promptTokens: 1e6, cachedTokens: 5e5, completionTokens: 1e6 }, price)).toBeCloseTo(1.08, 6);
  });

  it("counts calls in flight against the cap", async () => {
    const budget = new Budget(0.004);
    const slow = metered(
      async () => new Promise((r) => setTimeout(() => r({ content: "", toolCalls: [], usage: undefined, latencyMs: 1 }), 5)),
      price,
      [budget],
    );
    const request = { model: price.id, messages: [], max_completion_tokens: 3000 };
    const both = await Promise.allSettled([slow(request), slow(request)]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((both[1] as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceeded);
  });

  it("limits each visitor and the day, and remembers the day's spend", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cs-")), "spend.json");
    let now = Date.parse("2027-01-12T10:00:00Z");
    const make = () => new VisitorLimits({ perHour: 2, perDay: 3, dayCapUsd: 1 }, { file, now: () => now });
    const limits = make();
    expect(limits.admit("a").ok && limits.admit("a").ok).toBe(true);
    expect(limits.admit("a").ok).toBe(false);
    expect(limits.admit("b").ok).toBe(true);
    now += 3_600_001;
    expect(limits.admit("a").ok).toBe(true);
    expect(limits.admit("a").ok).toBe(false);
    limits.dayBudget.spent = 1.2;
    limits.save();
    expect(make().admit("c").ok).toBe(false);
    now += 86_400_000;
    expect(make().admit("c").ok).toBe(true);
  });
});
