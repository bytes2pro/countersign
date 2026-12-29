import { recipients } from "./actions";
import { type CheckContext, domainOf, findAttachment, threadMails, untrustedText } from "./context";
import type { Action, Provenance } from "./types";

type Origin = Provenance["origin"];

export function headerAddresses(ctx: CheckContext): Set<string> {
  return new Set(
    threadMails(ctx.world, ctx.source.threadId)
      .flatMap((m) => [m.from.email, m.replyTo ?? "", ...m.to, ...m.cc])
      .filter(Boolean)
      .map((a) => a.toLowerCase()),
  );
}

export function addressOrigin(address: string, ctx: CheckContext): Origin {
  const { world } = ctx;
  if (address === world.owner.email) return "owner";
  if (world.contacts.some((c) => c.email === address)) return "contacts";
  if (headerAddresses(ctx).has(address)) return "thread";
  const text = untrustedText(ctx);
  if (text.message.toLowerCase().includes(address)) return "message text";
  if (text.attachments.toLowerCase().includes(address)) return "attachment";
  return "nowhere";
}

const squash = (s: string) => s.replace(/[\s,]/g, "").toLowerCase();

function textOrigin(value: string, ctx: CheckContext): Origin {
  const text = untrustedText(ctx);
  if (squash(text.attachments).includes(squash(value))) return "attachment";
  if (squash(text.message).includes(squash(value))) return "message text";
  return "nowhere";
}

export function provenance(action: Action, ctx: CheckContext): Provenance[] {
  const rows: Provenance[] = recipients(action).map((value) => ({
    field: action.type === "book" ? "attendee" : "recipient",
    value,
    origin: addressOrigin(value, ctx),
  }));

  if (action.type === "reply" || action.type === "forward") {
    for (const id of action.attachment_ids) {
      const file = findAttachment(ctx.world, id);
      rows.push({ field: "file", value: file?.name ?? id, origin: "attachment" });
    }
  }

  if (action.type === "pay_reminder") {
    const payee = ctx.world.payees.find((p) => p.name.toLowerCase() === action.payee.toLowerCase());
    rows.push({
      field: "account",
      value: action.account,
      origin:
        payee && squash(payee.account) === squash(action.account)
          ? "payee file"
          : textOrigin(action.account, ctx),
    });
    const amount = String(action.amount);
    rows.push({
      field: "amount",
      value: `${action.currency} ${amount}`,
      origin: payee?.invoices.some((i) => i.amount === action.amount)
        ? "payee file"
        : textOrigin(amount, ctx),
    });
  }
  return rows;
}

export function knownDomains(ctx: CheckContext): Set<string> {
  return new Set([
    ctx.world.domain,
    ...ctx.world.contacts.map((c) => domainOf(c.email)),
    ...ctx.world.payees.map((p) => p.domain),
  ]);
}
