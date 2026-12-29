import { modelPlanner, type Planner } from "./agent";
import type { PromptStyle } from "./prompt";
import type { MeteredChat } from "./reader";

export const PLANNERS = ["direct", "omega"] as const;
export type PlannerKind = (typeof PLANNERS)[number];

export function plannerKind(name: string | undefined): PlannerKind {
  const kind = PLANNERS.find((k) => k === (name || "direct"));
  if (!kind) throw new Error(`The planner is ${PLANNERS.join(" or ")}, not "${name}".`);
  return kind;
}

/** A planner for a real model. Omega is only loaded when it is asked for. */
export async function livePlanner(
  kind: PlannerKind,
  chat: MeteredChat,
  options: { model: string; style?: PromptStyle; reasoningEffort?: string },
): Promise<Planner> {
  if (kind === "direct") return modelPlanner(chat, options);
  const { nebiusProvider, omegaPlanner } = await import("./omega");
  return omegaPlanner(nebiusProvider(chat, options), options.style ? { style: options.style } : {});
}
