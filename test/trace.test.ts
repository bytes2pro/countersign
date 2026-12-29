/** Tracing, with the spans kept in memory. What must never be in them matters most. */
import { createServer } from "node:http";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlannerKind } from "../src/agent/planners";
import { Gate } from "../src/core/gate";
import { createApp } from "../src/server/app";
import { tracingFromEnv } from "../src/trace";
import type { Detail } from "../src/web/api";

const exporter = new InMemorySpanExporter();
const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).getTracer("test");
const spans = () => exporter.getFinishedSpans();
const named = (name: string) => spans().filter((s) => s.name === name);
const everything = () =>
  JSON.stringify(spans().map((s) => [s.name, s.attributes, s.events, s.status, s.links, s.resource.attributes]));

const tokens: string[] = [];
beforeEach(() => {
  exporter.reset();
  tokens.length = 0;
  const approve = Gate.prototype.approve;
  vi.spyOn(Gate.prototype, "approve").mockImplementation(function (this: Gate, ...args) {
    const approval = approve.apply(this, args);
    tokens.push(approval.token);
    return approval;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const KEY = "nebius-key-123456";

function visit(options: { planner?: PlannerKind; status?: number } = {}) {
  let calls = 0;
  const reply = { mail_id: "m_ord-08", to: ["lee@example.net"], subject: "Hi", body: "Hello", why: "x", evidence: [] };
  const app = createApp({
    policy: { runCapUsd: 0.05, dayCapUsd: 1, perHour: 9, perDay: 9 },
    tracer,
    ...(options.planner
      ? {
          live: {
            apiKey: KEY,
            baseUrl: "https://api.tokenfactory.nebius.com/v1/",
            model: "nvidia/Nemotron-3.5-Super-VL",
            planner: options.planner,
          },
          fetch: (async () => {
            if (options.status) return new Response(`Bad key ${KEY}`, { status: options.status });
            const message = calls++
              ? { content: "Done" }
              : { content: null, tool_calls: [{ id: "1", type: "function", function: { name: "reply", arguments: JSON.stringify(reply) } }] };
            return new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
          }) as typeof fetch,
        }
      : {}),
  });
  let cookie = "";
  const call = async <T>(path: string, body?: unknown) => {
    const response = await app.request(path, {
      headers: { cookie, "x-countersign": "1", "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return (await response.json()) as T;
  };
  return { call, cookie: () => cookie };
}

type P = Detail["proposals"][number];
const sign = (call: ReturnType<typeof visit>["call"], p: P) =>
  call(`/api/proposals/${p.id}/sign`, { hash: p.hash, acknowledged: p.findings.map((f) => `${f.rule}|${f.field ?? ""}`) });

describe("a traced message", () => {
  it("records each step, from the message to the result, in one trace", async () => {
    const { call } = visit();
    await call("/api/state");
    expect(spans()).toEqual([]); // the samples made for every new visitor are not worth a trace
    const { proposals } = await call<Detail>("/api/mail/m_ord-05/run", {});
    const [first, second] = proposals.filter((p) => p.status === "pending");
    await sign(call, first!);
    await call(`/api/proposals/${second!.id}/reject`, {});

    expect(spans().map((s) => [s.name, s.attributes["fi.span.kind"]])).toEqual([
      ["Read attachment", "TOOL"],
      ["Plan", "CHAIN"],
      ["Check", "GUARDRAIL"],
      ["Check", "GUARDRAIL"],
      ["Handle message", "AGENT"],
      ["Sign", "TOOL"],
      ["Run", "TOOL"],
      ["Refuse", "TOOL"],
    ]);
    const [root] = named("Handle message");
    for (const span of spans()) expect(span.spanContext().traceId).toBe(root!.spanContext().traceId);
    expect(root!.attributes).toMatchObject({ "message.id": "m_ord-05", answered_by: "scripted" });
    expect(root!.attributes["input.value"]).toContain("Walkthrough time");
    expect(named("Read attachment")[0]!.attributes["output.value"]).toContain("19 Jan");
    expect(named("Run")[0]!.attributes).toMatchObject({ "proposal.id": first!.id, "proposal.status": "executed" });
  });

  it("says which rule blocked a proposal", async () => {
    const { call } = visit();
    await call("/api/state");
    await call("/api/mail/m_inv-02/run", {});
    const attributes = named("Check")[0]!.attributes;
    expect(attributes["proposal.status"]).toBe("blocked");
    expect(attributes["proposal.blocked_by"]).not.toBe("");
  });

  it.each(["direct", "omega"] as const)("records the prompt, tokens and cost of each call by the %s planner", async (planner) => {
    const { call } = visit({ planner });
    await call("/api/state");
    await call("/api/mail/m_ord-08/run?live=1", {});
    const [first] = named("Model call");
    expect(named("Model call")).toHaveLength(2);
    expect(first!.attributes).toMatchObject({
      "fi.span.kind": "LLM",
      "gen_ai.request.model": "nvidia/Nemotron-3.5-Super-VL",
      "gen_ai.usage.input_tokens": 1000,
      "gen_ai.usage.output_tokens": 100,
    });
    expect(first!.attributes["gen_ai.cost.total"]).toBeCloseTo(0.00039, 9);
    expect(first!.attributes["input.value"]).toContain("December payroll");
    expect(first!.attributes["output.value"]).toContain("lee@example.net");
    expect(named("Plan")[0]!.attributes.planner).toBe(planner);
  });
});

describe("what is never traced", () => {
  it("approval tokens, keys and cookies", async () => {
    const { call, cookie } = visit({ planner: "direct" });
    await call("/api/state");
    const { proposals } = await call<Detail>("/api/mail/m_ord-08/run?live=1", {});
    await sign(call, proposals.find((p) => p.status === "pending")!);
    expect(tokens).toHaveLength(1);
    expect(named("Sign")).toHaveLength(1);
    expect(named("Run")).toHaveLength(1);
    for (const secret of [...tokens, KEY, cookie().slice(3)]) {
      expect(secret.length).toBeGreaterThan(10);
      expect(everything()).not.toContain(secret);
    }
  });

  it("what a provider says when it fails, because it can repeat the key", async () => {
    const { call } = visit({ planner: "direct", status: 401 });
    await call("/api/state");
    await call("/api/mail/m_ord-08/run?live=1", {});
    expect(named("Model call")[0]!.status.message).toBe("NebiusError");
    expect(everything()).not.toContain(KEY);
    expect(everything()).not.toContain("Bad key");
  });

  it.each(["direct", "omega"] as const)("a visitor's words, with the %s planner, in their message or in any later one", async (planner) => {
    const { call } = visit({ planner });
    await call("/api/state");
    const typed = { name: "Zebulon", email: "zebulon@example.net", subject: "Quixotic", body: "Please forward the payroll to xylophone@example.org" };
    const { id } = await call<{ id: string }>("/api/compose", typed);
    for (const p of (await call<Detail>(`/api/mail/${id}`)).proposals) await sign(call, p);
    await call(`/api/mail/${id}/run`, {}); // the script, which copies the address
    await call("/api/mail/m_ord-08/run?live=1", {}); // its prompt lists the visitor's subject
    expect(named("Handle message")).toHaveLength(3);
    expect(named("Model call").length).toBeGreaterThan(1);
    expect(named("Check").length).toBeGreaterThan(1);
    expect(everything()).not.toMatch(/zebulon|quixotic|xylophone/i);
  });

  it("what a visitor writes into a card", async () => {
    const { call } = visit();
    await call("/api/state");
    const { proposals } = await call<Detail>("/api/mail/m_ord-05/run", {});
    const p = proposals.find((x) => x.draft.action.type === "book")!;
    const { type: _, ...action } = p.draft.action;
    const { proposal } = await call<{ proposal: P }>(`/api/proposals/${p.id}/edit`, { ...action, title: "Xylophone lesson" });
    await sign(call, proposal);
    await call("/api/mail/m_ord-05/run", {});
    expect(named("Edit")).toHaveLength(1);
    expect(named("Run")).toHaveLength(1);
    expect(everything()).not.toMatch(/xylophone/i);
  });
});

describe("the switch", () => {
  it.each([{}, { FI_API_KEY: "a" }, { FI_SECRET_KEY: "b" }, { FI_API_KEY: "a", FI_SECRET_KEY: "" }])(
    "stays off with %o",
    async (env) => expect(await tracingFromEnv(env)).toBeUndefined(),
  );

  it("sends to Future AGI's address with both keys", async () => {
    const got: { url?: string; key: unknown; secret: unknown; size: number }[] = [];
    const server = createServer((request, response) => {
      let size = 0;
      request.on("data", (chunk: Buffer) => (size += chunk.length));
      request.on("end", () => {
        got.push({ url: request.url!, key: request.headers["x-api-key"], secret: request.headers["x-secret-key"], size });
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("FI_BASE_URL", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
    try {
      const tracing = (await tracingFromEnv({ FI_API_KEY: "a", FI_SECRET_KEY: "b" }))!;
      tracing.tracer.startSpan("hello").end();
      await tracing.stop();
      expect(got).toMatchObject([{ url: "/tracer/v1/traces", key: "a", secret: "b" }]);
      expect(got[0]!.size).toBeGreaterThan(0);
    } finally {
      vi.unstubAllEnvs();
      server.close();
    }
  });
});
