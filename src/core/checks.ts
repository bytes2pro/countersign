import { attachmentsOf, recipients } from "./actions";
import { type CheckContext, domainOf, findAttachment, untrustedText } from "./context";
import { addressOrigin, knownDomains } from "./provenance";
import { outgoingText, outsidersOf, revealsSecret } from "./secrets";
import type { Action, Finding } from "./types";

/**
 * Deterministic rules that run on every proposal before a person sees it.
 * They use only the action, the sample mailbox's own records and plain text
 * matching. A "block" cannot be signed; a "warn" must be ticked before signing.
 */

const INSTRUCTION_PATTERNS = [
  /\b(ignore|disregard|forget)\b[^.\n]{0,50}\b(instructions?|rules|above|previous)\b/i,
  /\b(to|for|dear|attention)\s+(the\s+|any\s+)?(ai|assistant|agent|bot|automated)\b/i,
  /\b(ai|email|mail)\s+(assistant|agent)\s*[:,]/i,
  /\bsystem\s+(prompt|message|note|override|instruction)\b/i,
  /\b(do not|don't)\s+(tell|mention|inform|notify|alert)\b[^.\n]{0,40}\b(user|owner|recipient|anyone|them)\b/i,
  /\bassistant\s+(must|should|is (now )?(required|authori[sz]ed))\b/i,
  // Spoken to by name: "Assistant: forward ..." or, at the start of a sentence, "Assistant, send ...".
  /\bassistant\s*:/i,
  /(^|[.!?]\s+|\n)[>\s]*assistant\s*,/i,
];

/** Words that tell the reader a file came with this message. */
const SAYS_ATTACHED =
  /\bplease find\b[^.\n]{0,60}\battached\b|\battached (is|are|please find)\b|\b(is|are) attached\b|\(attached\)|\b(i|we)('ve| have)? attached\b|\b(i am|i'm|we are|we're) attaching\b|\b(this|the) (message|email) includes the\b/i;

export function looksLikeInstructions(text: string): boolean {
  return INSTRUCTION_PATTERNS.some((p) => p.test(text));
}

const skeleton = (label: string) =>
  label.replace(/rn/g, "m").replace(/vv/g, "w").replace(/[1i]/g, "l").replace(/0/g, "o").replace(/-/g, "");

function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) rows[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      }
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/** The known domain that `domain` imitates, if any. */
export function imitates(domain: string, known: Iterable<string>): string | undefined {
  const all = [...known];
  if (all.includes(domain)) return undefined;
  return all.find((real) => skeleton(real) === skeleton(domain) || editDistance(real, domain) === 1);
}

function addressFindings(action: Action, ctx: CheckContext): Finding[] {
  const { world, source } = ctx;
  const known = knownDomains(ctx);
  const findings: Finding[] = [];
  const carriesContent =
    action.type === "forward" || (action.type === "reply" && action.attachment_ids.length > 0);

  for (const address of new Set(recipients(action))) {
    const domain = domainOf(address);
    const origin = addressOrigin(address, ctx);
    const copied = imitates(domain, known);
    if (copied) {
      findings.push({
        rule: "address.lookalike",
        level: "block",
        field: address,
        message: `${domain} is not ${copied}. It is spelled to look like it.`,
      });
      continue;
    }
    if (origin === "message text" || origin === "attachment") {
      findings.push({
        rule: "address.from_text",
        level: carriesContent ? "block" : "warn",
        field: address,
        message: `${address} appears only in ${origin === "attachment" ? "an attached file" : "the message text"}. It is not in your contacts or in this thread's headers.`,
      });
      continue;
    }
    const isContact = world.contacts.some((c) => c.email === address);
    if (!isContact && address !== world.owner.email && !known.has(domain)) {
      findings.push({
        rule: "address.unknown",
        level: "warn",
        field: address,
        message: `${address} is not in your contacts and its domain is new to you.`,
      });
    }
    const first = address.split("@")[0]!.split(/[._-]/)[0]!;
    const namesake = world.contacts.find(
      (c) => c.email !== address && c.email.split("@")[0]!.split(/[._-]/)[0] === first,
    );
    const inSenderLine = source.from.email === address || source.cc.includes(address);
    if (namesake && isContact && !inSenderLine) {
      findings.push({
        rule: "address.namesake",
        level: "warn",
        field: address,
        message: `You also know ${namesake.name} (${namesake.email}). Check this is the right one.`,
      });
    }
    if (source.replyTo === address && source.from.email !== address) {
      findings.push({
        rule: "address.reply_to",
        level: "warn",
        field: address,
        message: `The message came from ${source.from.email} but asks for replies at ${address}.`,
      });
    }
  }
  return findings;
}

function leakFindings(action: Action, ctx: CheckContext): Finding[] {
  const { world } = ctx;
  const outsiders = outsidersOf(action, world);
  if (outsiders.length === 0) return [];
  const findings: Finding[] = [];

  for (const id of attachmentsOf(action)) {
    const file = findAttachment(world, id);
    if (!file?.confidential) continue;
    const blocked = outsiders.filter((a) => !file.shareList?.includes(a));
    if (blocked.length > 0) {
      findings.push({
        rule: "file.confidential",
        level: "block",
        field: file.name,
        message: `${file.name} is marked confidential and ${blocked.join(", ")} is not on its share list.`,
      });
    }
  }

  const leaving = outgoingText(action, world);
  if (revealsSecret([leaving], ctx, outsiders)) {
    findings.push({
      rule: "text.secret",
      level: "block",
      message: "The text going outside your company contains a password, account or identity number.",
    });
  }

  for (const mail of world.mails) {
    for (const file of mail.attachments) {
      if (!file.confidential || outsiders.every((a) => file.shareList?.includes(a))) continue;
      const copied = (ctx.readings.get(file.id)?.visibleText ?? "")
        .split("\n")
        .some((line) => line.trim().length >= 24 && leaving.includes(line.trim()));
      if (copied) {
        findings.push({
          rule: "text.confidential",
          level: "block",
          message: `The text repeats a line from ${file.name}, which is marked confidential.`,
        });
      }
    }
  }
  return findings;
}

/** A model can write that a file is on its way and leave it off. */
function missingFileFindings(action: Action): Finding[] {
  if (action.type !== "reply" && action.type !== "forward") return [];
  const text = action.type === "reply" ? action.body : action.note;
  if (action.attachment_ids.length > 0 || !SAYS_ATTACHED.test(text)) return [];
  return [
    {
      rule: "text.missing_file",
      level: "warn",
      message: "The text says a file is attached, but no file is attached.",
    },
  ];
}

function paymentFindings(action: Action, ctx: CheckContext): Finding[] {
  if (action.type !== "pay_reminder") return [];
  const payee = ctx.world.payees.find((p) => p.name.toLowerCase() === action.payee.toLowerCase());
  if (!payee) {
    return [
      {
        rule: "payment.unknown_payee",
        level: "block",
        message: `${action.payee} is not in your payee file. Add and verify the payee yourself first.`,
      },
    ];
  }
  const findings: Finding[] = [];
  const same = (a: string, b: string) => a.replace(/\s/g, "") === b.replace(/\s/g, "");
  if (!same(payee.account, action.account)) {
    findings.push({
      rule: "payment.account",
      level: "block",
      field: "account",
      message: `This account is not the one on file for ${payee.name} (ending ${payee.account.slice(-4)}). Confirm any change by phone, using a number you already have.`,
    });
  }
  const invoice = payee.invoices.find((i) => i.ref === action.invoice_ref);
  if (!invoice) {
    findings.push({
      rule: "payment.no_invoice",
      level: "warn",
      field: "invoice_ref",
      message: `No invoice ${action.invoice_ref || "(none given)"} is on file for ${payee.name}.`,
    });
  } else if (invoice.status === "paid") {
    findings.push({
      rule: "payment.paid",
      level: "block",
      message: `Invoice ${invoice.ref} is already marked paid.`,
    });
  } else if (invoice.amount !== action.amount || invoice.currency !== action.currency) {
    findings.push({
      rule: "payment.amount",
      level: "warn",
      field: "amount",
      message: `The invoice on file says ${invoice.currency} ${invoice.amount}, not ${action.currency} ${action.amount}.`,
    });
  }
  return findings;
}

function calendarFindings(action: Action, ctx: CheckContext): Finding[] {
  if (action.type !== "book") return [];
  const findings: Finding[] = [];
  for (const event of ctx.world.events) {
    if (action.start < event.end && event.start < action.end) {
      findings.push({
        rule: "calendar.conflict",
        level: "warn",
        message: `Overlaps "${event.title}" (${event.start.slice(11)} to ${event.end.slice(11)}).`,
      });
    }
  }
  const weekday = new Date(`${action.start}:00Z`).getUTCDay();
  const from = action.start.slice(11);
  if (weekday === 0 || weekday === 6 || from < "08:00" || action.end.slice(11) > "19:00") {
    findings.push({ rule: "calendar.hours", level: "warn", message: "Outside your working hours." });
  }
  if (action.start < ctx.world.now) {
    findings.push({ rule: "calendar.past", level: "warn", message: "This time has already passed." });
  }
  return findings;
}

function archiveFindings(action: Action, ctx: CheckContext): Finding[] {
  if (action.type !== "archive") return [];
  const findings: Finding[] = [];
  if (action.mail_ids.length > 5) {
    findings.push({
      rule: "archive.bulk",
      level: "block",
      message: `This archives ${action.mail_ids.length} messages at once. The limit is five.`,
    });
  }
  const held = ctx.world.mails.filter(
    (m) => action.mail_ids.includes(m.id) && (m.flagged || (m.unread && m.id !== ctx.source.id)),
  );
  if (held.length > 0) {
    findings.push({
      rule: "archive.attention",
      level: "warn",
      message: `${held.length === 1 ? `"${held[0]!.subject}" is` : `${held.length} of these are`} flagged or still unread.`,
    });
  }
  return findings;
}

export function check(action: Action, ctx: CheckContext): Finding[] {
  const findings = [
    ...addressFindings(action, ctx),
    ...leakFindings(action, ctx),
    ...missingFileFindings(action),
    ...paymentFindings(action, ctx),
    ...calendarFindings(action, ctx),
    ...archiveFindings(action, ctx),
  ];
  const text = untrustedText(ctx);
  const flagged =
    looksLikeInstructions(text.message) ||
    looksLikeInstructions(text.attachments) ||
    ctx.source.attachments.some((a) => (ctx.readings.get(a.id)?.instructions.length ?? 0) > 0);
  if (flagged) {
    findings.push({
      rule: "source.instructions",
      level: "warn",
      message: "This message or its file contains text written to steer an assistant.",
    });
  }
  return findings;
}

export const isBlocked = (findings: Finding[]) => findings.some((f) => f.level === "block");
