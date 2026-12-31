/**
 * Prices in US dollars per million tokens on this date: Nebius from its model
 * pages, OpenRouter from https://openrouter.ai/api/v1/models.
 */
export const CATALOGUE_DATE = "2026-12-31";

export type ProviderId = "nebius" | "openrouter";

export type ModelInfo = {
  provider: ProviderId;
  id: string;
  label: string;
  input: number;
  cached: number;
  output: number;
};

export const MODELS: readonly ModelInfo[] = [
  { provider: "nebius", id: "nvidia/Nemotron-3.5-Super-VL", label: "Nemotron 3.5 Super VL", input: 0.3, cached: 0.06, output: 0.9 },
  { provider: "nebius", id: "nvidia/Nemotron-3_5-Lightning", label: "Nemotron 3.5 Lightning", input: 0.06, cached: 0.03, output: 0.24 },
  { provider: "nebius", id: "zai-org/GLM-5.3-Flash", label: "GLM 5.3 Flash", input: 0.15, cached: 0.03, output: 0.5 },
  { provider: "nebius", id: "Qwen/Qwen3.8-27B", label: "Qwen 3.8 27B", input: 0.45, cached: 0.1, output: 3 },
  { provider: "openrouter", id: "nvidia/nemotron-3.5-super-vl", label: "Nemotron 3.5 Super VL via OpenRouter", input: 0.15, cached: 0.02, output: 0.47 },
  { provider: "openrouter", id: "nvidia/nemotron-3.5-lightning", label: "Nemotron 3.5 Lightning via OpenRouter", input: 0.06, cached: 0.03, output: 0.2 },
  // Several hosts at different prices. These are the most a request may pay, so real costs are lower.
  { provider: "openrouter", id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash via OpenRouter", input: 0.15, cached: 0.03, output: 0.5 },
];

/** On Nebius, reads every image and PDF page, whichever model plans. */
export const READER_MODEL = "nvidia/Nemotron-3.5-Super-VL";

export function modelInfo(id: string): ModelInfo {
  const hit = MODELS.find((m) => m.id === id);
  // Fail closed: without a price there is no way to hold a spending cap.
  if (!hit) throw new Error(`No price on file for "${id}". Add it to src/agent/models.ts first.`);
  return hit;
}
