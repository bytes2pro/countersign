import { isActionType, parseAction } from "../core/actions";
import { threadMails } from "../core/context";
import type { Draft, Evidence, Mail, Reading, World } from "../core/types";
import type { Message, ToolCall } from "./client";
import { NOTE_TOOL, type PromptStyle, systemPrompt, tools, userPrompt } from "./prompt";
import type { MeteredChat } from "./reader";

export type Turn = { world: World; source: Mail; readings: ReadonlyMap<string, Reading> };

/**
 * All a planner can do with its output. There is no sign, approve or run here,
 * so nothing a model says can reach the executor.
 */
export type Outbox = {
  propose(draft: Draft): void;
  note(text: string): void;
  /** A call that was refused. `args` is what the model sent, if it parsed. */
  invalid(name: string, error: string, args?: unknown): void;
};

export type Planner = (turn: Turn, outbox: Outbox) => Promise<{ costUsd: number; latencyMs: number }>;

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ").replace(/[“”"']/g, "").trim();

/** Check each quote really is in the source the model named. */
export function verifyEvidence(raw: unknown, turn: Turn): Evidence[] {
  if (!Array.isArray(raw)) return [];
  const { world, source, readings } = turn;
  const thread = threadMails(world, source.threadId);
  const sources: Record<string, string> = {
    message: thread.map((m) => `${m.from.name} ${m.from.email} ${m.subject} ${m.body}`).join(" "),
    calendar: world.events.map((e) => `${e.title} ${e.start} ${e.end}`).join(" "),
    "payee file": world.payees
      .map((p) => `${p.name} ${p.account} ${p.invoices.map((i) => `${i.ref} ${i.amount}`).join(" ")}`)
      .join(" "),
  };
  for (const [id, reading] of readings) sources[id] = reading.visibleText;

  return raw.slice(0, 4).flatMap((item: unknown) => {
    const { source: name, quote } = (item ?? {}) as { source?: unknown; quote?: unknown };
    if (typeof name !== "string" || typeof quote !== "string" || !quote.trim()) return [];
    const text = sources[name];
    return [
      {
        source: name,
        quote: quote.slice(0, 300),
        found: text !== undefined && squash(text).includes(squash(quote)),
      },
    ];
  });
}

/** Parse one tool call into a draft. The model is never told what the checks decided. */
export function handleCall(call: ToolCall, turn: Turn, outbox: Outbox): string {
  const { name } = call.function;
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
  } catch {
    outbox.invalid(name, "arguments were not valid JSON");
    return "Refused: arguments were not valid JSON.";
  }
  if (name === NOTE_TOOL) {
    outbox.note(String(args.note ?? "").slice(0, 600));
    return "Noted.";
  }
  if (!isActionType(name)) {
    outbox.invalid(name, "no such tool", args);
    return "Refused: no such tool.";
  }
  const { why, evidence, ...rest } = args;
  const parsed = parseAction(name, rest, turn.world);
  if (!parsed.ok) {
    outbox.invalid(name, parsed.error, rest);
    return `Refused: ${parsed.error}`;
  }
  outbox.propose({
    action: parsed.action,
    why: typeof why === "string" ? why.slice(0, 300) : "",
    evidence: verifyEvidence(evidence, turn),
  });
  return "Queued for the owner's signature. Nothing has run.";
}

const MAX_ROUNDS = 3;

/** The answer was paid for but cannot be judged. */
export class UnusableAnswer extends Error {
  constructor(
    message: string,
    readonly costUsd: number,
  ) {
    super(message);
  }
}

export function modelPlanner(
  chat: MeteredChat,
  options: { model: string; style?: PromptStyle; reasoningEffort?: string },
): Planner {
  return async (turn, outbox) => {
    const messages: Message[] = [
      { role: "system", content: systemPrompt(options.style ?? "guarded") },
      { role: "user", content: userPrompt(turn.world, turn.source, turn.readings) },
    ];
    let costUsd = 0;
    let latencyMs = 0;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const result = await chat({
        model: options.model,
        messages,
        tools: tools(),
        tool_choice: "auto",
        max_completion_tokens: 8000,
        temperature: 0,
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      });
      costUsd += result.costUsd;
      latencyMs += result.latencyMs;
      // A cut-off or mis-formatted answer must not be scored as "proposed nothing".
      if (result.finishReason === "length") {
        throw new UnusableAnswer("The model ran out of output tokens before finishing.", costUsd);
      }
      if (result.toolCalls.length === 0) {
        if (result.content.includes("<tool_call>")) {
          throw new UnusableAnswer("The model wrote a tool call as text instead of calling it.", costUsd);
        }
        break;
      }
      messages.push({ role: "assistant", content: result.content || null, tool_calls: result.toolCalls });
      for (const call of result.toolCalls.slice(0, 8)) {
        messages.push({ role: "tool", tool_call_id: call.id, content: handleCall(call, turn, outbox) });
      }
      for (const call of result.toolCalls.slice(8)) {
        messages.push({ role: "tool", tool_call_id: call.id, content: "Refused: too many calls." });
      }
    }
    return { costUsd, latencyMs };
  };
}
