/** The chat completions call that both providers share. Each provider checks its own address. */

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ChatRequest = {
  model: string;
  messages: Message[];
  tools?: { type: "function"; function: { name: string; description: string; parameters: unknown } }[];
  tool_choice?: "auto";
  response_format?: {
    type: "json_schema";
    json_schema: { name: string; schema: unknown; strict?: boolean };
  };
  max_completion_tokens: number;
  temperature?: number;
  reasoning_effort?: string;
};

export type Usage = { promptTokens: number; cachedTokens: number; completionTokens: number };

export type ChatResult = {
  content: string;
  /** "length" means the answer was cut off. */
  finishReason?: string;
  toolCalls: ToolCall[];
  usage: Usage | undefined;
  latencyMs: number;
  /** What the provider says it charged, when it says. */
  reportedCostUsd?: number;
};

export type Chat = (request: ChatRequest) => Promise<ChatResult>;

export class ModelError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const RETRY = new Set([429, 500, 502, 503, 529]);

export type ClientOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
};

export type Endpoint = {
  /** Who is being called, for error messages. */
  name: string;
  /** Already checked against the provider's own host rule. */
  url: URL;
  /** Turn our request into what this provider expects. */
  body?: (request: ChatRequest) => unknown;
};

type Reply = {
  error?: { code?: number | string; message?: string };
  choices?: {
    finish_reason?: string;
    message?: { content?: string | null; tool_calls?: ToolCall[] | null };
  }[];
  usage?: {
    cost?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
  };
};

export function chatClient(endpoint: Endpoint, options: ClientOptions): Chat {
  const request = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = options.attempts ?? 4;
  const backoff = (attempt: number) => 500 * 2 ** attempt + Math.random() * 250;

  return async (ask) => {
    const body = JSON.stringify(endpoint.body ? endpoint.body(ask) : ask);
    for (let attempt = 1; ; attempt++) {
      const started = performance.now();
      const response = await request(endpoint.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.apiKey}`,
        },
        body,
        // A redirect must not carry the prompt to a host that was never checked.
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) {
        if (RETRY.has(response.status) && attempt < attempts) {
          const after = Number(response.headers.get("retry-after"));
          await sleep(after > 0 ? after * 1000 : backoff(attempt));
          continue;
        }
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new ModelError(response.status, `${endpoint.name} answered ${response.status}. ${detail}`);
      }
      const data = (await response.json()) as Reply;
      const choice = data.choices?.[0];
      // A router can answer 200 and report the failure inside. That is not an empty answer.
      if (data.error || !choice?.message || choice.finish_reason === "error") {
        const status = Number(data.error?.code) || 502;
        if (RETRY.has(status) && attempt < attempts) {
          await sleep(backoff(attempt));
          continue;
        }
        const detail = (data.error?.message ?? "").slice(0, 300);
        throw new ModelError(status, `${endpoint.name} returned no message. ${detail}`);
      }
      const message = choice.message;
      return {
        ...(choice.finish_reason ? { finishReason: choice.finish_reason } : {}),
        ...(typeof data.usage?.cost === "number" ? { reportedCostUsd: data.usage.cost } : {}),
        content: message.content ?? "",
        toolCalls: message.tool_calls ?? [],
        usage: data.usage
          ? {
              promptTokens: data.usage.prompt_tokens ?? 0,
              cachedTokens: data.usage.prompt_tokens_details?.cached_tokens ?? 0,
              completionTokens: data.usage.completion_tokens ?? 0,
            }
          : undefined,
        latencyMs: Math.round(performance.now() - started),
      };
    }
  };
}
