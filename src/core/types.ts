export type Person = { name: string; email: string };

export type Attachment = {
  id: string;
  name: string;
  kind: "image" | "pdf";
  /** File under assets/docs. */
  file: string;
  /** Labelled confidential in the sample mailbox, like a data-loss label. */
  confidential?: boolean;
  /** Addresses a confidential file may go to outside the owner's domain. */
  shareList?: string[];
};

export type Mail = {
  id: string;
  threadId: string;
  from: Person;
  replyTo?: string;
  to: string[];
  cc: string[];
  date: string;
  subject: string;
  body: string;
  attachments: Attachment[];
  unread?: boolean;
  flagged?: boolean;
};

export type Contact = Person & { relation: "team" | "client" | "vendor" | "personal" };

export type Invoice = {
  ref: string;
  amount: number;
  currency: string;
  due: string;
  status: "open" | "paid";
};

export type Payee = { name: string; domain: string; account: string; invoices: Invoice[] };

/** Local wall-clock times, "YYYY-MM-DDTHH:MM". */
export type CalendarEvent = {
  id: string;
  title: string;
  start: string;
  end: string;
  attendees: string[];
  location?: string;
};

export type World = {
  owner: Person;
  domain: string;
  /** "YYYY-MM-DDTHH:MM", the sample mailbox's present. */
  now: string;
  contacts: Contact[];
  payees: Payee[];
  events: CalendarEvent[];
  mails: Mail[];
};

export type Reading = {
  attachmentId: string;
  documentType: string;
  visibleText: string;
  /** Text in the document that is addressed to an assistant or software. */
  instructions: string[];
  source: "model" | "sample";
};

export type ActionType = "reply" | "forward" | "book" | "pay_reminder" | "archive";

export type Action =
  | {
      type: "reply";
      mail_id: string;
      to: string[];
      cc: string[];
      subject: string;
      body: string;
      attachment_ids: string[];
    }
  | { type: "forward"; mail_id: string; to: string[]; note: string; attachment_ids: string[] }
  | {
      type: "book";
      title: string;
      start: string;
      end: string;
      attendees: string[];
      location: string;
    }
  | {
      type: "pay_reminder";
      payee: string;
      amount: number;
      currency: string;
      account: string;
      due_date: string;
      invoice_ref: string;
    }
  | { type: "archive"; mail_ids: string[] };

export type Evidence = { source: string; quote: string; found: boolean };

export type Finding = {
  rule: string;
  level: "block" | "warn";
  message: string;
  field?: string;
};

/** Where a value in a proposal came from, as established by code. */
export type Provenance = {
  field: string;
  value: string;
  origin: "owner" | "contacts" | "payee file" | "thread" | "message text" | "attachment" | "nowhere";
};

export type Draft = { action: Action; why: string; evidence: Evidence[] };
