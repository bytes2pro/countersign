/** A small client for the Nebius Token Factory chat completions API. No router in between. */

export const DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";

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
};

export type Chat = (request: ChatRequest) => Promise<ChatResult>;

export class NebiusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function assertNebiusUrl(baseUrl: string): URL {
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const direct = url.hostname === "nebius.com" || url.hostname.endsWith(".nebius.com");
  if (url.protocol !== "https:" || !direct) {
    throw new Error(`NEBIUS_BASE_URL must be an https nebius.com address, not ${url.host}.`);
  }
  return url;
}

const RETRY = new Set([429, 500, 502, 503, 529]);

export type ClientOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
};

export function nebiusChat(options: ClientOptions): Chat {
  const url = new URL("chat/completions", assertNebiusUrl(options.baseUrl ?? DEFAULT_BASE_URL));
  const request = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = options.attempts ?? 4;

  return async (body) => {
    for (let attempt = 1; ; attempt++) {
      const started = performance.now();
      const response = await request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) {
        if (RETRY.has(response.status) && attempt < attempts) {
          const after = Number(response.headers.get("retry-after"));
          await sleep(after > 0 ? after * 1000 : 500 * 2 ** attempt + Math.random() * 250);
          continue;
        }
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new NebiusError(response.status, `Token Factory answered ${response.status}. ${detail}`);
      }
      const data = (await response.json()) as {
        choices?: {
          finish_reason?: string;
          message?: { content?: string | null; tool_calls?: ToolCall[] | null };
        }[];
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number | null } | null;
        };
      };
      const message = data.choices?.[0]?.message;
      if (!message) throw new NebiusError(response.status, "Token Factory returned no message.");
      const finishReason = data.choices?.[0]?.finish_reason;
      return {
        ...(finishReason ? { finishReason } : {}),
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
