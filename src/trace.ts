/**
 * Optional tracing to Future AGI. Off unless both FI_API_KEY and FI_SECRET_KEY are set.
 *
 * Never recorded: approval tokens, API keys, cookies, provider error text, and
 * anything a visitor typed. The callers in src/server decide what is safe to
 * describe; `content` is where that decision is made.
 */
import { ROOT_CONTEXT, type SpanContext, SpanStatusCode, type Span, trace, type Tracer } from "@opentelemetry/api";
import type { ChatRequest, ChatResult } from "./agent/nebius";
import type { MeteredChat } from "./agent/reader";

const MAX_TEXT = 20_000;

export type Kind = "AGENT" | "CHAIN" | "LLM" | "TOOL" | "GUARDRAIL";
export type Fields = Record<string, string | number | boolean | undefined>;

const silent = trace.wrapSpanContext({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 });

/** One step of a trace. With tracing off every method does nothing. */
export class Step {
  constructor(
    readonly tracer: Tracer | undefined,
    readonly span: Span = silent,
    /** Says no once a visitor has typed anything this step could repeat. */
    readonly open = () => true,
    readonly session = "",
  ) {}

  get context(): SpanContext {
    return this.span.spanContext();
  }

  /** Facts that never hold anyone's words: counts, statuses, names of rules. */
  facts(fields: Fields) {
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) this.span.setAttribute(key, value);
  }

  /** Words. Dropped when a visitor may have typed them. */
  content(fields: { input?: unknown; output?: unknown }) {
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      const text = !this.open()
        ? "(not recorded: a visitor may have typed this)"
        : typeof value === "string"
          ? value
          : JSON.stringify(value);
      this.span.setAttribute(`${key}.value`, text.slice(0, MAX_TEXT));
    }
  }

  async child<T>(name: string, kind: Kind, work: (step: Step) => Promise<T> | T): Promise<T> {
    return step(this.tracer, name, kind, { parent: this.context, open: this.open, session: this.session }, work);
  }
}

export async function step<T>(
  tracer: Tracer | undefined,
  name: string,
  kind: Kind,
  options: { parent?: SpanContext; open: () => boolean; session: string },
  work: (step: Step) => Promise<T> | T,
): Promise<T> {
  if (!tracer) return work(new Step(undefined, silent, options.open, options.session));
  const parent = options.parent ? trace.setSpanContext(ROOT_CONTEXT, options.parent) : ROOT_CONTEXT;
  const span = tracer.startSpan(
    name,
    { attributes: { "fi.span.kind": kind, "session.id": options.session } },
    parent,
  );
  try {
    return await work(new Step(tracer, span, options.open, options.session));
  } catch (error) {
    // The kind of error only. A provider's message can repeat a key or the prompt.
    span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.constructor.name : "Error" });
    throw error;
  } finally {
    span.end();
  }
}

/** Record each model call the planner makes: prompt, tool calls, tokens and cost. */
export function tracedChat(chat: MeteredChat, parent: Step): MeteredChat {
  return (request: ChatRequest) =>
    parent.child("Model call", "LLM", async (s) => {
      s.facts({ "gen_ai.request.model": request.model });
      s.content({ input: request.messages });
      const result: ChatResult & { costUsd: number } = await chat(request);
      s.content({ output: { content: result.content, tool_calls: result.toolCalls.map((c) => c.function) } });
      s.facts({
        "gen_ai.usage.input_tokens": result.usage?.promptTokens,
        "gen_ai.usage.output_tokens": result.usage?.completionTokens,
        "gen_ai.usage.total_tokens": result.usage && result.usage.promptTokens + result.usage.completionTokens,
        "gen_ai.cost.total": result.costUsd,
      });
      return result;
    });
}

export type Tracing = { tracer: Tracer; stop: () => Promise<void> };

/** Nothing is loaded and nothing is sent unless both keys are there. */
export async function tracingFromEnv(env: NodeJS.ProcessEnv): Promise<Tracing | undefined> {
  if (!env.FI_API_KEY || !env.FI_SECRET_KEY) return undefined;
  const { ProjectType, register } = await import("@traceai/fi-core");
  const provider = register({
    projectName: env.FI_PROJECT_NAME || "countersign",
    projectType: ProjectType.OBSERVE,
    batch: true,
    setGlobalTracerProvider: false,
    headers: { "x-api-key": env.FI_API_KEY, "x-secret-key": env.FI_SECRET_KEY },
  });
  return { tracer: provider.getTracer("countersign"), stop: () => provider.shutdown() };
}
