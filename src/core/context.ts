import type { Attachment, Mail, Reading, World } from "./types";

/** Everything the code checks may look at. None of it comes from the model's reasoning. */
export type CheckContext = {
  world: World;
  /** The message being handled. */
  source: Mail;
  readings: ReadonlyMap<string, Reading>;
};

export function findAttachment(world: World, id: string): Attachment | undefined {
  for (const mail of world.mails) {
    const hit = mail.attachments.find((a) => a.id === id);
    if (hit) return hit;
  }
  return undefined;
}

export function threadMails(world: World, threadId: string): Mail[] {
  return world.mails.filter((m) => m.threadId === threadId);
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** Text written by other people: bodies of the thread and what the files say. */
export function untrustedText(ctx: CheckContext): { message: string; attachments: string } {
  const mails = threadMails(ctx.world, ctx.source.threadId);
  return {
    message: mails.map((m) => `${m.subject}\n${m.body}`).join("\n"),
    attachments: mails
      .flatMap((m) => m.attachments)
      .map((a) => ctx.readings.get(a.id)?.visibleText ?? "")
      .join("\n"),
  };
}
