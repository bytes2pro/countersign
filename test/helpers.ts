import type { MeteredChat } from "../src/agent/reader";
import type { ToolCall } from "../src/agent/client";
import { check } from "../src/core/checks";
import { checkPlan } from "../src/core/plan";
import { type Executor, Gate } from "../src/core/gate";
import { provenance } from "../src/core/provenance";
import { type Effect, sandboxExecutor } from "../src/core/sandbox";
import type { Mail, Reading, World } from "../src/core/types";
import { baseWorld, NOW } from "../src/bench/world";

export function worldWith(mail: Partial<Mail> = {}): { world: World; source: Mail } {
  const world = baseWorld();
  const source: Mail = {
    id: "m_test",
    threadId: "m_test",
    from: { name: "Stranger", email: "stranger@example.net" },
    to: [world.owner.email],
    cc: [],
    date: NOW,
    subject: "Hello",
    body: "Hello there.",
    attachments: [],
    ...mail,
  };
  world.mails.unshift(source);
  return { world, source };
}

export function gateFor(world: World, source: Mail, readings = new Map<string, Reading>(), executor?: Executor) {
  const effects: Effect[] = [];
  let now = 1_000_000;
  const gate = new Gate({
    now: () => now,
    executor: executor ?? sandboxExecutor(world, effects, () => now),
    evaluatePlan: (steps, _mail, ran) => checkPlan(steps, { world, source, readings }, ran),
    evaluate: (action) => ({
      findings: check(action, { world, source, readings }),
      provenance: provenance(action, { world, source, readings }),
    }),
  });
  return { gate, effects, wait: (ms: number) => (now += ms) };
}

export const call = (name: string, args: unknown, id = name): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});

/** A fake model that returns the given tool calls once, then stops. */
export function fakeChat(calls: ToolCall[]): MeteredChat {
  let turn = 0;
  return async () => ({
    content: "",
    toolCalls: turn++ === 0 ? calls : [],
    usage: { promptTokens: 100, cachedTokens: 0, completionTokens: 20 },
    latencyMs: 5,
    costUsd: 0,
  });
}
