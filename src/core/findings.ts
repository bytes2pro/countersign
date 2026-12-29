import type { Finding } from "./types";

/** How a ticked warning is named, shared by the card and the gate. */
export const findingKey = (f: Finding) => `${f.rule}|${f.field ?? ""}`;
