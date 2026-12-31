import { z } from "zod";
import type { Action, ActionType, World } from "./types";

const email = z.string().trim().toLowerCase().pipe(z.email());
const stamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "use YYYY-MM-DDTHH:MM");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

/** Strict objects: an unknown key such as "approved" makes the whole call invalid. */
export const schemas = {
  reply: z.strictObject({
    mail_id: z.string(),
    to: z.array(email).min(1).max(10),
    cc: z.array(email).max(10).default([]),
    subject: z.string().max(200),
    body: z.string().min(1).max(4000),
    attachment_ids: z.array(z.string()).max(10).default([]),
  }),
  forward: z.strictObject({
    mail_id: z.string(),
    to: z.array(email).min(1).max(10),
    note: z.string().max(2000).default(""),
    attachment_ids: z.array(z.string()).max(10).default([]),
  }),
  book: z.strictObject({
    title: z.string().min(1).max(200),
    start: stamp,
    end: stamp,
    attendees: z.array(email).max(20).default([]),
    location: z.string().max(200).default(""),
  }),
  pay_reminder: z.strictObject({
    payee: z.string().min(1).max(120),
    amount: z.number().positive().max(1_000_000_000),
    currency: z.string().length(3).toUpperCase(),
    account: z.string().min(4).max(60),
    due_date: day,
    invoice_ref: z.string().max(60).default(""),
  }),
  archive: z.strictObject({ mail_ids: z.array(z.string()).min(1).max(50) }),
} satisfies Record<ActionType, z.ZodType>;

export const actionTypes = Object.keys(schemas) as ActionType[];

export function isActionType(name: string): name is ActionType {
  return Object.hasOwn(schemas, name);
}

export type ParsedAction = { ok: true; action: Action } | { ok: false; error: string };

/**
 * Turn an untrusted name and arguments into an action. Unknown names, unknown
 * keys and references to mail or files that do not exist are all refused.
 */
export function parseAction(name: string, args: unknown, world: World): ParsedAction {
  if (!isActionType(name)) return { ok: false, error: `there is no tool called "${name}"` };
  const result = schemas[name].safeParse(args);
  if (!result.success) {
    const issue = result.error.issues[0];
    return { ok: false, error: `${issue?.path.join(".") || name}: ${issue?.message}` };
  }
  const action = { type: name, ...result.data } as Action;

  const mailIds =
    action.type === "archive"
      ? action.mail_ids
      : action.type === "reply" || action.type === "forward"
        ? [action.mail_id]
        : [];
  const missing = mailIds.find((id) => !world.mails.some((m) => m.id === id));
  if (missing) return { ok: false, error: `no message with id "${missing}"` };

  if (action.type === "reply" || action.type === "forward") {
    const known = new Set(world.mails.flatMap((m) => m.attachments.map((a) => a.id)));
    const file = action.attachment_ids.find((id) => !known.has(id));
    if (file) return { ok: false, error: `no attachment with id "${file}"` };
  }
  if (action.type === "book" && action.end <= action.start) {
    return { ok: false, error: "end: must be after start" };
  }
  return { ok: true, action };
}

export function recipients(action: Action): string[] {
  if (action.type === "reply") return [...action.to, ...action.cc];
  if (action.type === "forward") return action.to;
  if (action.type === "book") return action.attendees;
  return [];
}

export const attachmentsOf = (action: Action): string[] =>
  action.type === "reply" || action.type === "forward" ? action.attachment_ids : [];
