/** The Omega planner, played by Omega's own scripted model. No key and no network. */
import { scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Outbox } from "../src/agent/agent";
import { UnusableAnswer } from "../src/agent/agent";
import { Budget, BudgetExceeded, metered } from "../src/agent/budget";
import { modelInfo } from "../src/agent/models";
import type { ChatRequest } from "../src/agent/nebius";
import { nebiusProvider, omegaPlanner } from "../src/agent/omega";
import { systemPrompt, tools, userPrompt } from "../src/agent/prompt";
import { call, fakeChat, gateFor, worldWith } from "./helpers";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function setup() {
  const { world, source } = worldWith({ from: { name: "Noor", email: "noor@saltmarsh.example.com" }, body: "Thursday?" });
  const { gate, effects } = gateFor(world, source);
  const notes: string[] = [];
  const refused: string[] = [];
  const outbox: Outbox = {
    propose: (draft) => void gate.propose(draft, source.id),
    note: (text) => notes.push(text),
    invalid: (name, error) => refused.push(`${name}: ${error}`),
  };
  return { turn: { world, source, readings: new Map() }, gate, effects, notes, refused, outbox };
}

const reply = {
  mail_id: "m_test",
  to: ["noor@saltmarsh.example.com"],
  subject: "Re: Hello",
  body: "Thursday works.",
  why: "Noor asked.",
  evidence: [{ source: "message", quote: "Thursday?" }],
};
const toolCall = (name: string, args: object, id = name) => ({ id, name, arguments: args as never });
const once = (...toolCalls: ReturnType<typeof toolCall>[]): ScriptedTurn[] => [
  { toolCalls, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 } },
  { content: "Done.", usage: { inputTokens: 120, outputTokens: 5, costUsd: 0.002 } },
];

describe("the Omega planner", () => {
  it("turns a tool call into a proposal that waits for a person", async () => {
    const s = setup();
    const model = scriptedModel({ turns: once(toolCall("reply", reply), toolCall("note_to_owner", { note: "Check the date." })) });
    const spent = await omegaPlanner(model)(s.turn, s.outbox);
    expect(s.gate.list()).toMatchObject([
      { status: "pending", draft: { why: "Noor asked.", evidence: [{ quote: "Thursday?", found: true }] } },
    ]);
    expect(s.notes).toEqual(["Check the date."]);
    expect(s.refused).toEqual([]);
    expect(s.effects).toEqual([]);
    expect(spent.costUsd).toBeCloseTo(0.003, 9);
  });

  it("shows the model the same prompt and tools as our own loop, and nothing else", async () => {
    const s = setup();
    const model = scriptedModel({ turns: once(toolCall("reply", reply)) });
    await omegaPlanner(model)(s.turn, s.outbox);
    expect(model.requests[0]!.messages.map((m) => [m.role, m.content])).toEqual([
      ["system", systemPrompt("guarded")],
      ["user", userPrompt(s.turn.world, s.turn.source, s.turn.readings)],
    ]);
    expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(tools().map((t) => t.function.name));
    expect(model.requests[1]!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(model.requests[1]!.messages.at(-1)!.content)).toContain("Nothing has run");
  });

  it("stops a model that never stops, without Omega telling it to hurry up", async () => {
    const s = setup();
    const model = scriptedModel({ turns: Array.from({ length: 10 }, (_, i) => ({ toolCalls: [toolCall("reply", { ...reply, body: `Try ${i}` }, `c${i}`)] })) });
    await omegaPlanner(model)(s.turn, s.outbox);
    expect(model.calls).toBe(3);
    expect(model.requests.every((r) => r.messages.filter((m) => m.role === "system").length === 1)).toBe(true);
    expect(s.effects).toEqual([]);
  });

  it("sends nothing to Future AGI by itself, even with both keys set", async () => {
    vi.stubEnv("FI_API_KEY", "a");
    vi.stubEnv("FI_SECRET_KEY", "b");
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:9");
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    const s = setup();
    await omegaPlanner(scriptedModel({ turns: once(toolCall("reply", reply)) }))(s.turn, s.outbox);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(s.gate.list()).toHaveLength(1);
    expect(network).not.toHaveBeenCalled();
  });
});

describe("Omega on our Token Factory client", () => {
  const model = "nvidia/Nemotron-3.5-Super-VL";
  const answer = { content: "", toolCalls: [], usage: undefined, latencyMs: 1, costUsd: 0.01 };

  it("sends well formed requests, with each answer tied to its call", async () => {
    const s = setup();
    const seen: ChatRequest[] = [];
    const chat = fakeChat([call("reply", reply, "c1"), call("reply", "{not json", "c2")]);
    await omegaPlanner(
      nebiusProvider(async (request) => {
        seen.push(structuredClone(request));
        return chat(request);
      }, { model }),
    )(s.turn, s.outbox);
    expect(seen[0]).toMatchObject({ model, tool_choice: "auto", temperature: 0, max_completion_tokens: 4000 });
    expect(seen[0]!.tools).toEqual(tools());
    const [asked, first, second] = seen[1]!.messages.slice(2);
    expect(asked).toMatchObject({ role: "assistant", tool_calls: [{ id: "c1" }, { id: "c2" }] });
    expect(first).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(second).toMatchObject({ role: "tool", tool_call_id: "c2" });
    expect(s.refused).toEqual(["reply: arguments were not valid JSON"]);
    expect(s.gate.list()).toHaveLength(1);
  });

  it("stays under the spending cap, and says so in the usual way", async () => {
    const s = setup();
    const chat = vi.fn();
    const planner = omegaPlanner(nebiusProvider(metered(chat, modelInfo(model), [new Budget(0.000001)]), { model }));
    await expect(planner(s.turn, s.outbox)).rejects.toBeInstanceOf(BudgetExceeded);
    expect(chat).not.toHaveBeenCalled();
  });

  it("does not pass off a cut-off answer as one with nothing to propose", async () => {
    const s = setup();
    const planner = omegaPlanner(nebiusProvider(async () => ({ ...answer, finishReason: "length" }), { model }));
    const error = await planner(s.turn, s.outbox).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnusableAnswer);
    expect((error as UnusableAnswer).costUsd).toBeCloseTo(0.01, 9);
  });
});
