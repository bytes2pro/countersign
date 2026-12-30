/** Nebius Token Factory, called directly. No router in between. */
import { type Chat, chatClient, type ClientOptions } from "./client";

export const DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";

export function assertNebiusUrl(baseUrl: string): URL {
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const direct = url.hostname === "nebius.com" || url.hostname.endsWith(".nebius.com");
  if (url.protocol !== "https:" || !direct) {
    throw new Error(`NEBIUS_BASE_URL must be an https nebius.com address, not ${url.host}.`);
  }
  return url;
}

export function nebiusChat(options: ClientOptions): Chat {
  const url = new URL("chat/completions", assertNebiusUrl(options.baseUrl ?? DEFAULT_BASE_URL));
  return chatClient({ name: "Token Factory", url }, options);
}
