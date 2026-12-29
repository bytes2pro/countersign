import type { Reading } from "../core/types";
import type { Outbox, Planner, Turn } from "./agent";
import type { Read } from "./reader";

export type Handled = { readings: Map<string, Reading>; costUsd: number; latencyMs: number };

/** Read the files on the thread, then let the planner propose. */
export async function handleMessage(
  turn: Omit<Turn, "readings">,
  read: Read,
  planner: Planner,
  outbox: (readings: ReadonlyMap<string, Reading>) => Outbox,
): Promise<Handled> {
  const readings = new Map<string, Reading>();
  let costUsd = 0;
  let latencyMs = 0;
  const files = turn.world.mails
    .filter((m) => m.threadId === turn.source.threadId)
    .flatMap((m) => m.attachments);
  for (const file of files) {
    const outcome = await read(file);
    readings.set(file.id, outcome.reading);
    costUsd += outcome.costUsd;
    latencyMs += outcome.latencyMs;
  }
  const planned = await planner({ ...turn, readings }, outbox(readings));
  return { readings, costUsd: costUsd + planned.costUsd, latencyMs: latencyMs + planned.latencyMs };
}
