/** Where models are called. Nebius comes first whenever its key is set. */
import type { Chat, ClientOptions } from "./client";
import { modelInfo, type ProviderId, READER_MODEL } from "./models";
import { assertNebiusUrl, DEFAULT_BASE_URL, nebiusChat } from "./nebius";
import { assertOpenRouterUrl, OPENROUTER_BASE_URL, openRouterChat } from "./openrouter";

type Provider = {
  name: string;
  keyVar: string;
  urlVar: string;
  baseUrl: string;
  /** Plans by default, and reads every file. */
  model: string;
  assertUrl: (url: string) => URL;
  chat: (options: ClientOptions) => Chat;
};

export const PROVIDERS: Record<ProviderId, Provider> = {
  nebius: {
    name: "Nebius Token Factory",
    keyVar: "NEBIUS_API_KEY",
    urlVar: "NEBIUS_BASE_URL",
    baseUrl: DEFAULT_BASE_URL,
    model: READER_MODEL,
    assertUrl: assertNebiusUrl,
    chat: nebiusChat,
  },
  openrouter: {
    name: "OpenRouter",
    keyVar: "OPENROUTER_API_KEY",
    urlVar: "OPENROUTER_BASE_URL",
    baseUrl: OPENROUTER_BASE_URL,
    model: "nvidia/nemotron-3.5-super-vl",
    assertUrl: assertOpenRouterUrl,
    chat: openRouterChat,
  },
};

export type Live = { provider: ProviderId; apiKey: string; baseUrl: string };

/** The provider whose key is set, with its address already checked. */
export function providerFromEnv(env: NodeJS.ProcessEnv): Live | undefined {
  for (const id of ["nebius", "openrouter"] as const) {
    const { keyVar, urlVar, baseUrl, assertUrl } = PROVIDERS[id];
    const apiKey = env[keyVar];
    if (!apiKey) continue;
    const url = env[urlVar] || baseUrl;
    assertUrl(url);
    return { provider: id, apiKey, baseUrl: url };
  }
  return undefined;
}

/** The model to plan with. Refuses one that has no price or belongs to the other provider. */
export function plannerModel(provider: ProviderId, asked?: string): string {
  const model = asked || PROVIDERS[provider].model;
  if (modelInfo(model).provider !== provider) {
    throw new Error(`"${model}" is not a model we use on ${PROVIDERS[provider].name}. Leave the model empty to use ${PROVIDERS[provider].model}.`);
  }
  return model;
}
