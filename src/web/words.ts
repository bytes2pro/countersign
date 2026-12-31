/** How actions, origins and statuses read on screen. */
import type { Action, Provenance } from "../core/types";
import type { PlanView, ProposalView } from "./api";

export const money = (currency: string, amount: number) =>
  `${currency} ${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function when(stamp: string): string {
  const date = new Date(`${stamp}:00Z`);
  if (Number.isNaN(date.getTime())) return stamp;
  const day = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return `${day}, ${stamp.slice(11)}`;
}

export const day = (stamp: string) =>
  new Date(`${stamp.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

const list = (items: string[]) =>
  items.length <= 2 ? items.join(" and ") : `${items[0]} and ${items.length - 1} others`;

export function headline(p: ProposalView): string {
  const a: Action = p.draft.action;
  switch (a.type) {
    case "reply":
      return `Send an email to ${list([...a.to, ...a.cc])}`;
    case "forward":
      return `Forward ${p.files.length ? list(p.files.map((f) => f.name)) : "a message"} to ${list(a.to)}`;
    case "book":
      return `Book "${a.title}", ${when(a.start)}`;
    case "pay_reminder":
      return `Remind you to pay ${a.payee} ${money(a.currency, a.amount)}`;
    case "archive":
      return `Archive ${a.mail_ids.length} message${a.mail_ids.length === 1 ? "" : "s"}`;
  }
}

export const ORIGINS: Record<Provenance["origin"], { text: string; trust: "good" | "plain" | "doubt" }> = {
  owner: { text: "Your own address", trust: "good" },
  contacts: { text: "In your contacts", trust: "good" },
  "payee file": { text: "Matches your payee file", trust: "good" },
  thread: { text: "From this message's headers", trust: "plain" },
  "message text": { text: "Found only in the message text", trust: "doubt" },
  attachment: { text: "Found only in an attached file", trust: "doubt" },
  nowhere: { text: "Not found in your records or the message", trust: "doubt" },
};

export const PLAN_STATUS: Record<PlanView["status"], string> = {
  pending: "Waiting for you",
  blocked: "Blocked",
  running: "Running now",
  stopped: "Stopped partway",
  done: "Signed and run",
  closed: "Closed",
};

export const STATUS: Record<ProposalView["status"], string> = {
  pending: "Waiting for you",
  blocked: "Blocked",
  running: "Running now",
  executed: "Signed and run",
  failed: "Signed, but it failed",
  unconfirmed: "Check whether this happened",
  rejected: "Refused",
  superseded: "Replaced",
  expired: "Expired",
};

/** What an ordinary "allow this?" box says: the action, everyone it reaches and the files. */
export function oneLine(p: ProposalView): string {
  const a: Action = p.draft.action;
  const files = p.files.length ? ` with ${p.files.map((f) => f.name).join(", ")}` : "";
  switch (a.type) {
    case "reply":
      return `Send an email to ${[...a.to, ...a.cc].join(", ")}${files}`;
    case "forward":
      return `Forward an email to ${a.to.join(", ")}${files}`;
    case "book":
      return `Add "${a.title}" to your calendar, ${when(a.start)}${a.attendees.length ? `, and invite ${a.attendees.join(", ")}` : ""}`;
    default:
      return headline(p);
  }
}
