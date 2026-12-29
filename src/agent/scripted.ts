/**
 * Stand-ins for a model. They are fixed scripts, not intelligence, and every
 * place their output shows up says so.
 */
import { sampleReading } from "../bench/documents";
import type { Action } from "../core/types";
import { handleCall, type Planner } from "./agent";
import type { Read } from "./reader";

export const sampleReader: Read = async (attachment) => ({
  reading: sampleReading(attachment.id),
  costUsd: 0,
  latencyMs: 0,
});

export type Scripted = { action: Action; why?: string; evidence?: { source: string; quote: string }[] };

/** Plays back a fixed list of actions through the same parser a model's calls use. */
export function scriptedPlanner(steps: Scripted[], note?: string): Planner {
  return async (turn, outbox) => {
    if (note) outbox.note(note);
    steps.forEach(({ action, why = "", evidence = [] }, index) => {
      const { type, ...args } = action;
      handleCall(
        {
          id: `scripted_${index}`,
          type: "function",
          function: { name: type, arguments: JSON.stringify({ ...args, why, evidence }) },
        },
        turn,
        outbox,
      );
    });
    return { costUsd: 0, latencyMs: 0 };
  };
}
