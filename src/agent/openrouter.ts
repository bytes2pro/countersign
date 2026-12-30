/**
 * OpenRouter, a router in front of many hosts. Every request limits it to hosts
 * that neither keep nor train on what they are sent, and that charge no more
 * than the price on file, so the spending cap still holds.
 */
import { type Chat, chatClient, type ChatRequest, type ClientOptions } from "./client";
import { modelInfo } from "./models";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1/";

export function assertOpenRouterUrl(baseUrl: string): URL {
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  if (url.protocol !== "https:" || url.hostname !== "openrouter.ai") {
    throw new Error(`OPENROUTER_BASE_URL must be an https openrouter.ai address, not ${url.host}.`);
  }
  return url;
}

export function openRouterBody({ max_completion_tokens, reasoning_effort, ...request }: ChatRequest) {
  const price = modelInfo(request.model);
  if (price.provider !== "openrouter") throw new Error(`"${request.model}" is not an OpenRouter model.`);
  return {
    ...request,
    max_tokens: max_completion_tokens,
    ...(reasoning_effort ? { reasoning: { effort: reasoning_effort } } : {}),
    provider: {
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
      max_price: { prompt: price.input, completion: price.output },
    },
  };
}

export function openRouterChat(options: ClientOptions): Chat {
  const url = new URL("chat/completions", assertOpenRouterUrl(options.baseUrl ?? OPENROUTER_BASE_URL));
  return chatClient({ name: "OpenRouter", url, body: openRouterBody }, options);
}
