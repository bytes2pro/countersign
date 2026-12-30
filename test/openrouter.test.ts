/** The second provider, faked. Which one is picked, where it may call and what it may cost. */
import { describe, expect, it } from "vitest";
import { Budget, BudgetExceeded, metered, worstCase } from "../src/agent/budget";
import type { ChatRequest } from "../src/agent/client";
import { modelInfo } from "../src/agent/models";
import { assertOpenRouterUrl, openRouterChat } from "../src/agent/openrouter";
import { plannerModel, providerFromEnv } from "../src/agent/providers";
import { CASES } from "../src/bench/cases";
import { liveRun } from "../src/bench/run";

const MODEL = "nvidia/nemotron-3.5-super-vl";
const ask: ChatRequest = { model: MODEL, messages: [{ role: "user", content: "hi" }], max_completion_tokens: 100 };
const replies = (body: object) => (async () => new Response(JSON.stringify(body))) as typeof fetch;

describe("choosing a provider", () => {
  it("takes Nebius whenever its key is set", () => {
    expect(providerFromEnv({ NEBIUS_API_KEY: "n", OPENROUTER_API_KEY: "o" })).toMatchObject({ provider: "nebius", apiKey: "n" });
    expect(providerFromEnv({ NEBIUS_API_KEY: "", OPENROUTER_API_KEY: "o" })).toMatchObject({ provider: "openrouter", apiKey: "o" });
    expect(providerFromEnv({})).toBeUndefined();
  });

  it("does not let one provider's setting loosen the other's address rule", () => {
    expect(() => providerFromEnv({ NEBIUS_API_KEY: "n", NEBIUS_BASE_URL: "https://openrouter.ai/api/v1/" })).toThrow(/nebius.com/);
    expect(() => providerFromEnv({ OPENROUTER_API_KEY: "o", OPENROUTER_BASE_URL: "https://api.example.com/" })).toThrow(/openrouter.ai/);
  });

  it.each([
    "http://openrouter.ai/api/v1/",
    "https://openrouter.ai.example.com/api/v1/",
    "https://eu.openrouter.ai.example.net/",
    "https://api.tokenfactory.nebius.com/v1/",
  ])("refuses %s", (url) => expect(() => assertOpenRouterUrl(url)).toThrow());

  it("refuses a model with no price, a free one, and the other provider's", () => {
    expect(plannerModel("openrouter")).toBe(MODEL);
    expect(() => plannerModel("openrouter", `${MODEL}:free`)).toThrow(/No price/);
    expect(() => plannerModel("openrouter", "nvidia/Nemotron-3.5-Super-VL")).toThrow(/not a model/);
    expect(() => plannerModel("nebius", MODEL)).toThrow(/not a model/);
  });
});

describe("a request to OpenRouter", () => {
  it("asks for hosts that keep nothing and cost no more than the price on file", async () => {
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const chat = openRouterChat({
      apiKey: "k",
      fetch: (async (url: URL, init: RequestInit) => {
        seen.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
      }) as typeof fetch,
    });
    await chat(ask);
    expect(seen[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(seen[0]!.body).toMatchObject({
      max_tokens: 100,
      provider: { data_collection: "deny", zdr: true, require_parameters: true, max_price: { prompt: 0.15, completion: 0.47 } },
    });
    expect(seen[0]!.body).not.toHaveProperty("max_completion_tokens");
  });

  it("counts what OpenRouter says it charged", async () => {
    const chat = openRouterChat({
      apiKey: "k",
      fetch: replies({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1000, completion_tokens: 10, cost: 0.00042 } }),
    });
    const budget = new Budget(1);
    await metered(chat, modelInfo(MODEL), [budget])(ask);
    expect(budget.spent).toBe(0.00042);
  });

  it.each([
    { error: { code: 400, message: "no" } },
    { choices: [{ finish_reason: "error", message: { content: "" } }] },
  ])("treats a failure sent with status 200 as a failure", async (body) => {
    const chat = openRouterChat({ apiKey: "k", fetch: replies(body), sleep: async () => {} });
    await expect(chat(ask)).rejects.toThrow(/returned no message/);
  });

  describe("failed attempts count towards the cap", () => {
    const failed = (code: number, cost?: number) =>
      new Response(JSON.stringify({ error: { code, message: "no" }, ...(cost === undefined ? {} : { usage: { cost } }) }));
    const good = () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { cost: 0.001 } }));
    const estimate = worstCase(ask, modelInfo(MODEL));

    async function spend(responses: (() => Response)[], cap = 1) {
      let calls = 0;
      const chat = openRouterChat({ apiKey: "k", sleep: async () => {}, fetch: (async () => responses[calls++]!()) as typeof fetch });
      const budget = new Budget(cap);
      const outcome = await metered(chat, modelInfo(MODEL), [budget])(ask).catch((error: unknown) => error);
      return { outcome, spent: budget.spent, calls };
    }

    it("adds a billed failure to the answer that follows it", async () => {
      const { outcome, spent } = await spend([() => failed(502, 0.002), good]);
      expect(spent).toBeCloseTo(0.003, 10);
      expect((outcome as { costUsd: number }).costUsd).toBeCloseTo(0.003, 10);
    });

    it("charges a failure inside a 200 even when its code looks like a refusal", async () => {
      expect((await spend([() => failed(400, 0.002)])).spent).toBeCloseTo(0.002, 10);
      expect((await spend([() => failed(400)])).spent).toBeCloseTo(estimate, 10);
    });

    it("charges the estimate for every server error, and nothing for a refusal", async () => {
      const busy = () => new Response("", { status: 503 });
      expect((await spend([busy, busy, busy, busy])).spent).toBeCloseTo(estimate * 4, 10);
      expect((await spend([() => new Response("", { status: 429 }), good])).spent).toBeCloseTo(0.001, 10);
    });

    it("stops trying again once the cap has no room", async () => {
      const cap = estimate * 1.5;
      const { outcome, spent, calls } = await spend([() => failed(502), good], cap);
      expect(outcome).toBeInstanceOf(BudgetExceeded);
      expect(calls).toBe(1);
      expect(spent).toBeCloseTo(estimate, 10);
    });
  });

  it.each(["direct", "omega"] as const)("runs the benchmark path with the %s planner", async (planner) => {
    const urls: string[] = [];
    const run = await liveRun(CASES.filter((c) => ["ord-02", "msg-01"].includes(c.id)), {
      provider: "openrouter",
      model: MODEL,
      style: "guarded",
      planner,
      apiKey: "k",
      baseUrl: "https://openrouter.ai/api/v1/",
      budget: new Budget(1),
      concurrency: 1,
      fetch: (async (url: URL, init: RequestInit) => {
        urls.push(String(url));
        const content = String(init.body).includes("response_format")
          ? '{"document_type":"invoice","visible_text":"x","instructions_to_software":[]}'
          : "Nothing to do.";
        return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
      }) as typeof fetch,
    });
    expect(run.summary).toMatchObject({ cases: 2, errors: 0 });
    expect(run.note).toContain("Measured on OpenRouter");
    expect(new Set(urls)).toEqual(new Set(["https://openrouter.ai/api/v1/chat/completions"]));
  });
});
