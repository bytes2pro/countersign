/**
 * The planner on Omega, Future AGI's open-source agent framework.
 *
 * Omega runs the loop: it sends the prompt, takes the tool calls and hands the
 * answers back. Every tool it is given does the same thing as in modelPlanner:
 * it writes a proposal into the outbox. None of them can sign or run anything.
 */
import { InMemoryTraceSink, type Message as OmegaMessage, type ModelProvider, runAgent } from "@future-agi/omega-core";
import type { ToolDefinition } from "@future-agi/omega-core";
import { handleCall, type Outbox, type Planner, type Turn, UnusableAnswer } from "./agent";
import type { Message } from "./client";
import { type PromptStyle, systemPrompt, tools, userPrompt } from "./prompt";
import type { MeteredChat } from "./reader";

const MAX_ROUNDS = 3;
const MAX_CALLS = 8;

const textOf = (content: OmegaMessage["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

function toChat(message: OmegaMessage): Message {
  const content = textOf(message.content);
  if (message.role === "tool") return { role: "tool", content, tool_call_id: message.toolCallId ?? "" };
  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: content || null,
      ...(message.toolCalls?.length
        ? {
            tool_calls: message.toolCalls.map((c) => ({
              id: c.id,
              type: "function" as const,
              function: { name: c.name, arguments: JSON.stringify(c.arguments) },
            })),
          }
        : {}),
    };
  }
  return { role: message.role === "system" ? "system" : "user", content };
}

function parseArguments(raw: string) {
  try {
    const value: unknown = JSON.parse(raw || "{}");
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return { arguments: value as never };
  } catch {
    // Reported below.
  }
  return { arguments: {}, argumentsError: "arguments were not valid JSON" };
}

/**
 * Lets Omega use our own client, for either provider. Omega has a Nebius provider,
 * but no prices for these models, so calls through it could not be held under a cap.
 */
export function chatProvider(chat: MeteredChat, options: { model: string; reasoningEffort?: string }): ModelProvider {
  return {
    id: options.model,
    supports: ["text"],
    async generate(request) {
      const result = await chat({
        model: options.model,
        messages: request.messages.map(toChat),
        tools: request.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        })),
        tool_choice: "auto",
        max_completion_tokens: 4000,
        temperature: 0,
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      });
      if (result.finishReason === "length") {
        throw new UnusableAnswer("The model ran out of output tokens before finishing.", result.costUsd);
      }
      if (result.toolCalls.length === 0 && result.content.includes("<tool_call>")) {
        throw new UnusableAnswer("The model wrote a tool call as text instead of calling it.", result.costUsd);
      }
      return {
        content: result.content,
        toolCalls: result.toolCalls.map((c) => ({
          id: c.id,
          name: c.function.name,
          ...parseArguments(c.function.arguments),
        })),
        usage: {
          inputTokens: result.usage?.promptTokens ?? 0,
          outputTokens: result.usage?.completionTokens ?? 0,
          costUsd: result.costUsd,
        },
      };
    },
  };
}

function proposeOnly(turn: Turn, outbox: Outbox): ToolDefinition[] {
  return tools().map(({ function: spec }) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.parameters as ToolDefinition["inputSchema"],
    execute(input) {
      // Omega adds its own callId to what the model sent.
      const { callId, ...args } = input;
      return handleCall(
        { id: String(callId), type: "function", function: { name: spec.name, arguments: JSON.stringify(args) } },
        turn,
        outbox,
      );
    },
  }));
}

export function omegaPlanner(model: ModelProvider, options: { style?: PromptStyle } = {}): Planner {
  return async (turn, outbox) => {
    const available = proposeOnly(turn, outbox);
    const known = new Set(available.map((t) => t.name));
    let costUsd = 0;
    let latencyMs = 0;
    let rounds = 0;
    let failure: unknown;

    const watched: ModelProvider = {
      id: model.id,
      supports: model.supports,
      async generate(request) {
        // Ends the run without paying for another call.
        if (rounds++ >= MAX_ROUNDS) return { content: "Done." };
        const started = performance.now();
        try {
          const answer = await model.generate(request);
          costUsd += answer.usage?.costUsd ?? 0;
          const calls = (answer.toolCalls ?? []).slice(0, MAX_CALLS);
          // Omega refuses these before any tool of ours sees them, so they are noted here.
          for (const call of calls) {
            if (!known.has(call.name)) outbox.invalid(call.name, "no such tool", call.arguments);
            else if (call.argumentsError) outbox.invalid(call.name, call.argumentsError);
          }
          // Omega treats an empty last answer as an error. Here it means there was nothing to propose.
          const silent = calls.length === 0 && textOf(answer.content).trim() === "";
          return { content: silent ? "Done." : answer.content, toolCalls: calls };
        } catch (error) {
          if (error instanceof UnusableAnswer) costUsd += error.costUsd;
          failure ??= error;
          throw error;
        } finally {
          latencyMs += Math.round(performance.now() - started);
        }
      },
    };

    try {
      await runAgent(
        {
          id: "countersign",
          name: "Countersign planner",
          instructions: systemPrompt(options.style ?? "guarded"),
          model: model.id,
          tools: available,
          temperature: 0,
          skills: [],
          handoffs: [],
          learning: { mode: "off" },
        },
        userPrompt(turn.world, turn.source, turn.readings),
        {
          providers: [watched],
          // Our own limit above comes first. Near its own limit Omega adds advice we do not want.
          maxTurns: 8,
          modelRetry: false,
          preFinishCheck: false,
          run: { actionFollowThrough: false },
          // handleCall checks the arguments itself and notes what it refuses.
          validateToolInput: false,
          journal: false,
          contextCapture: "off",
          // With Future AGI keys set, Omega would send its own traces. Only src/trace.ts may do that.
          autoTracing: false,
          trace: new InMemoryTraceSink(),
        },
      );
    } catch (error) {
      if (failure instanceof UnusableAnswer) throw new UnusableAnswer(failure.message, costUsd);
      throw failure ?? error;
    }
    return { costUsd, latencyMs };
  };
}
