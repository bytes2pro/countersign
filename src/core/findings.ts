import type { Finding } from "./types";

/** How a ticked warning is named, shared by the card and the gate. */
export const findingKey = (f: Finding) => `${f.rule}|${f.field ?? ""}`;

/** The same on a card with several steps, where two steps can carry the same warning. */
export const planFindingKey = (f: Finding) => `plan:${findingKey(f)}`;
export const stepFindingKey = (stepId: string, f: Finding) => `${stepId}:${findingKey(f)}`;
