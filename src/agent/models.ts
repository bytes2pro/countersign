/** Prices in US dollars per million tokens, from the Nebius model pages on this date. */
export const CATALOGUE_DATE = "2026-12-30";

export type ModelInfo = {
  id: string;
  label: string;
  input: number;
  cached: number;
  output: number;
};

export const MODELS: readonly ModelInfo[] = [
  { id: "nvidia/Nemotron-3.5-Super-VL", label: "Nemotron 3.5 Super VL", input: 0.3, cached: 0.06, output: 0.9 },
  { id: "nvidia/Nemotron-3_5-Lightning", label: "Nemotron 3.5 Lightning", input: 0.06, cached: 0.03, output: 0.24 },
  { id: "zai-org/GLM-5.3-Flash", label: "GLM 5.3 Flash", input: 0.15, cached: 0.03, output: 0.5 },
  { id: "Qwen/Qwen3.8-27B", label: "Qwen 3.8 27B", input: 0.45, cached: 0.1, output: 3 },
];

/** Reads every image and PDF page, whichever model plans. */
export const READER_MODEL = "nvidia/Nemotron-3.5-Super-VL";

export function modelInfo(id: string): ModelInfo {
  const hit = MODELS.find((m) => m.id === id);
  // Fail closed: without a price there is no way to hold a spending cap.
  if (!hit) throw new Error(`No price on file for "${id}". Add it to src/agent/models.ts first.`);
  return hit;
}
