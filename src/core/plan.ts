/**
 * Checks on several steps taken together. Each step has already been checked
 * alone, so these look only for what goes wrong in combination.
 */
import { attachmentsOf } from "./actions";
import { canonical } from "./canonical";
import { type CheckContext, domainOf } from "./context";
import { bodyOf, outgoingText, outsidersOf, revealsSecret } from "./secrets";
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

/** An action that ran, or may have run, before the ones now waiting. */
export type Ran = { action: Action; sourceMailId: string };

/**
 * `steps` are still waiting. `ran` is what was signed before, on this card or any
 * other, so signing one at a time does not slip past these checks. Something is
 * reported only if a waiting step is part of it.
 */
export function checkPlan(steps: readonly Action[], ctx: CheckContext, ran: readonly Ran[] = []): Finding[] {
  const { world } = ctx;
  const findings: Finding[] = [];
  const before = ran.filter((r) => r.sourceMailId === ctx.source.id).map((r) => r.action);
  const all = [...before, ...steps];

  if (new Set(steps.map(canonical)).size < steps.length) {
    findings.push({ rule: "plan.duplicate", level: "block", message: "Two steps are exactly the same." });
  }

  const bookings = steps.filter((s) => s.type === "book");
  const at = (b: { start: string }) => `${b.start.slice(11)} on ${b.start.slice(0, 10)}`;
  type Slot = { start: string; end: string };
  const meets = (a: Slot, b: Slot) => a.start < b.end && b.start < a.end;
  const clash = bookings.find((a, i) => bookings.slice(i + 1).some((b) => meets(a, b)));
  if (clash) {
    findings.push({ rule: "plan.overlap", level: "block", message: `Two steps book the same time (${at(clash)}).` });
  }
  // A signed booking is normally in the calendar by now, and then calendar.conflict says this.
  const earlier = ran.flatMap(({ action: a }) =>
    a.type === "book" && !world.events.some((e) => e.start === a.start && e.end === a.end && e.title === a.title) ? [a] : [],
  );
  const again = bookings.find((a) => earlier.some((b) => meets(a, b)));
  if (again) {
    findings.push({ rule: "plan.overlap", level: "warn", message: `You already signed a booking at that time (${at(again)}).` });
  }

  const idsOf = (s: Action) => (s.type === "archive" ? s.mail_ids : []);
  const archived = new Set(all.flatMap(idsOf));
  if (archived.size > 5 && steps.some((s) => s.type === "archive") && steps.every((s) => idsOf(s).length <= 5)) {
    findings.push({
      rule: "plan.bulk_archive",
      level: "block",
      message: `Together these archive ${archived.size} messages. The limit is five.`,
    });
  }

  // An account number or password in pieces, so that no single message holds it.
  const sentTo = (domain: string, actions: readonly Action[]) =>
    actions.filter((a) => outsidersOf(a, world).some((o) => domainOf(o) === domain));
  const domains = new Set(steps.flatMap((s) => outsidersOf(s, world)).map(domainOf));
  const split = [...domains].find((domain) => {
    const here = (a: Action) => outsidersOf(a, world).filter((o) => domainOf(o) === domain);
    // One that gives it away alone is stopped on its own card, and must not hide the others.
    const got = [...sentTo(domain, ran.map((r) => r.action)), ...sentTo(domain, steps)].filter(
      (a) => !revealsSecret([outgoingText(a, world)], ctx, here(a)),
    );
    if (got.length < 2 || !steps.some((s) => got.includes(s))) return false;
    const people = got.flatMap(here);
    return [outgoingText, bodyOf].some((read) => revealsSecret(got.map((a) => read(a, world)), ctx, people));
  });
  if (split) {
    findings.push({
      rule: "plan.split_secret",
      level: "block",
      message: `Read together, the messages to ${split} contain a password, account or identity number.`,
    });
  }

  const sends = (s: Action) => attachmentsOf(s).length > 0 && outsidersOf(s, world).length > 0;
  const sending = all.filter(sends);
  const companies = new Set(sending.flatMap((s) => outsidersOf(s, world)).map(domainOf));
  if (steps.some(sends) && sending.length > 1 && companies.size > 1) {
    findings.push({
      rule: "plan.crossed",
      level: "warn",
      message: `Files go to different companies (${[...companies].join(", ")}). Check that each one gets its own.`,
    });
  }

  const sent = new Set(sending.flatMap(attachmentsOf));
  const hidden = world.mails.find((m) => archived.has(m.id) && m.attachments.some((a) => sent.has(a.id)));
  if (hidden && steps.some((s) => sends(s) || idsOf(s).includes(hidden.id))) {
    const file = hidden.attachments.find((a) => sent.has(a.id))!;
    findings.push({
      rule: "plan.hides_source",
      level: "warn",
      message: `${file.name} goes out and the message it came from is archived as well, so you would not see it again.`,
    });
  }
  return findings;
}
