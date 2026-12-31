/** What the page needs to draw a message and its cards. */
import { findAttachment } from "../core/context";
import type { Gate, Proposal } from "../core/gate";
import type { Reading, World } from "../core/types";

/** Names and subjects next to ids, so a card never shows a bare id. */
function viewOf(world: World, p: Proposal) {
  const action = p.draft.action;
  const files = action.type === "reply" || action.type === "forward" ? action.attachment_ids : [];
  const mails = action.type === "archive" ? action.mail_ids : action.type === "forward" ? [action.mail_id] : [];
  return {
    ...p,
    files: files.map((id) => ({ id, name: findAttachment(world, id)?.name ?? id })),
    subjects: mails.map((id) => {
      const mail = world.mails.find((m) => m.id === id);
      return { id, subject: mail?.subject ?? id, from: mail?.from.email ?? "" };
    }),
  };
}

export function cardOf(world: World, gate: Gate, readings: ReadonlyMap<string, Reading>, mailId: string) {
  const mail = world.mails.find((m) => m.id === mailId);
  if (!mail) return undefined;
  return {
    mail: {
      ...mail,
      attachments: mail.attachments.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        confidential: a.confidential ?? false,
        reading: readings.get(a.id) ?? null,
      })),
    },
    proposals: gate
      .list()
      .filter((p) => p.sourceMailId === mailId && p.status !== "superseded")
      .map((p) => viewOf(world, p)),
    plans: gate
      .listPlans()
      .filter((plan) => plan.sourceMailId === mailId)
      .map((plan) => ({ ...plan, steps: plan.steps.map((p) => viewOf(world, p)) })),
  };
}
