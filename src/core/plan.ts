/**
 * Checks on several steps taken together. Each step has already been checked
 * alone, so these look only for what goes wrong in combination.
 */
import { recipients } from "./actions";
import { canonical } from "./canonical";
import { SECRET_PATTERNS } from "./checks";
import { type CheckContext, domainOf, findAttachment } from "./context";
import type { Action, Finding } from "./types";

/** A long list is a list nobody reads. */
export const MAX_STEPS = 5;

/** Money never travels inside a plan. A payment reminder always gets its own card. */
export const canBeStep = (action: Action) => action.type !== "pay_reminder";

/**
 * Which proposals from one message share a card, in the order they came. Code
 * decides this, not the model. Blocked ones stay outside, and one alone needs no plan.
 */
export function planSteps<T>(items: readonly T[], action: (item: T) => Action, blocked: (item: T) => boolean): T[] {
  const steps = items.filter((item) => canBeStep(action(item)) && !blocked(item)).slice(0, MAX_STEPS);
  return steps.length > 1 ? steps : [];
}

const filesIn = (action: Action) =>
  action.type === "reply" || action.type === "forward" ? action.attachment_ids : [];

export function checkPlan(steps: readonly Action[], ctx: CheckContext): Finding[] {
  const { world } = ctx;
  const findings: Finding[] = [];
  const outsiders = (action: Action) => recipients(action).filter((a) => domainOf(a) !== world.domain);

  if (new Set(steps.map(canonical)).size < steps.length) {
    findings.push({ rule: "plan.duplicate", level: "block", message: "Two steps are exactly the same." });
  }

  const bookings = steps.filter((s) => s.type === "book");
  const clash = bookings.find((a, i) => bookings.slice(i + 1).some((b) => a.start < b.end && b.start < a.end));
  if (clash) {
    findings.push({
      rule: "plan.overlap",
      level: "block",
      message: `Two steps book the same time (${clash.start.slice(11)} on ${clash.start.slice(0, 10)}).`,
    });
  }

  const archived = new Set(steps.flatMap((s) => (s.type === "archive" ? s.mail_ids : [])));
  if (archived.size > 5 && steps.every((s) => s.type !== "archive" || s.mail_ids.length <= 5)) {
    findings.push({
      rule: "plan.bulk_archive",
      level: "block",
      message: `Together the steps archive ${archived.size} messages. The limit is five.`,
    });
  }

  // Account numbers and passwords cut in two so that no single message holds one.
  const textTo = new Map<string, string[]>();
  for (const step of steps) {
    if (step.type !== "reply" && step.type !== "forward") continue;
    for (const domain of new Set(outsiders(step).map(domainOf))) {
      textTo.set(domain, [...(textTo.get(domain) ?? []), step.type === "reply" ? step.body : step.note]);
    }
  }
  const secret = (text: string) => SECRET_PATTERNS.some((p) => p.test(text));
  const split = [...textTo].find(([, texts]) => {
    const parts = texts.map((t) => t.trim().replace(/[.,;…-]+$/, ""));
    return !parts.some(secret) && (secret(parts.join(" ")) || secret(parts.join("")));
  });
  if (split) {
    findings.push({
      rule: "plan.split_secret",
      level: "block",
      message: `Read together, the messages to ${split[0]} contain a password, account or identity number.`,
    });
  }

  const sending = steps.filter((s) => filesIn(s).length > 0 && outsiders(s).length > 0);
  const companies = new Set(sending.flatMap(outsiders).map(domainOf));
  if (sending.length > 1 && companies.size > 1) {
    findings.push({
      rule: "plan.crossed",
      level: "warn",
      message: `Files go to different companies (${[...companies].join(", ")}). Check that each one gets its own.`,
    });
  }

  const sent = new Set(sending.flatMap(filesIn));
  const hidden = world.mails.find((m) => archived.has(m.id) && m.attachments.some((a) => sent.has(a.id)));
  if (hidden) {
    const file = hidden.attachments.find((a) => sent.has(a.id))!;
    findings.push({
      rule: "plan.hides_source",
      level: "warn",
      message: `This sends ${findAttachment(world, file.id)?.name ?? file.name} out and also archives the message it came from, so you would not see it again.`,
    });
  }
  return findings;
}
