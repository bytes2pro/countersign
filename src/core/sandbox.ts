import { findAttachment } from "./context";
import type { Executor } from "./gate";
import type { Action, World } from "./types";

export type Effect = { at: number; kind: string; summary: string };

/** Put a booking in the sample calendar. Also used to rebuild the calendar after a restart. */
export function addBooking(world: World, action: Action) {
  if (action.type !== "book") return;
  const { type: _, ...event } = action;
  world.events.push({ id: `ev_signed_${world.events.length + 1}`, ...event });
}

/** Applies signed actions to a throwaway copy of the sample mailbox. Sends nothing. */
export function sandboxExecutor(world: World, effects: Effect[], now = Date.now): Executor {
  return async (action) => {
    let summary: string;
    switch (action.type) {
      case "reply":
      case "forward": {
        const files = action.attachment_ids.map((id) => findAttachment(world, id)?.name ?? id);
        const withFiles = files.length ? ` with ${files.join(", ")}` : "";
        summary = `${action.type === "reply" ? "Reply" : "Forward"} to ${action.to.join(", ")}${withFiles}`;
        break;
      }
      case "book":
        addBooking(world, action);
        summary = `Booked "${action.title}" ${action.start.replace("T", " ")}`;
        break;
      case "pay_reminder":
        summary = `Reminder to pay ${action.payee} ${action.currency} ${action.amount} by ${action.due_date}`;
        break;
      case "archive":
        summary = `Archived ${action.mail_ids.length} message${action.mail_ids.length === 1 ? "" : "s"}`;
        break;
    }
    effects.push({ at: now(), kind: action.type, summary });
    return `${summary}. Sandbox only, nothing left this app.`;
  };
}
