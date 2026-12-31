/** The signing card: exactly what would happen, where each value came from, and the signature. */
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { findingKey } from "../../core/findings";
import type { Action, Finding, Provenance } from "../../core/types";
import { api, type CardData, type ProposalView, type State } from "../api";
import { Breakable, Guilloche, Icon, Stamp } from "../ui";
import { headline, money, ORIGINS, STATUS, when } from "../words";
import { tone } from "./Inbox";

function Origin({ rows, field, value }: { rows: Provenance[]; field: string; value: string }) {
  const row = rows.find((r) => r.field === field && r.value === value) ?? rows.find((r) => r.field === field);
  if (!row) return null;
  const { text, trust } = ORIGINS[row.origin];
  return (
    <span className={`origin origin-${trust}`}>
      <Icon name={trust === "doubt" ? "warn" : "check"} />
      {text}
    </span>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Content({ p }: { p: ProposalView }) {
  const a = p.draft.action;
  const rows = p.provenance;
  const people = (field: string, list: string[]) =>
    list.map((address) => (
      <span key={address} className="value">
        <span className="address">{address}</span>
        <Origin rows={rows} field={field} value={address} />
      </span>
    ));
  const files = p.files.length > 0 && (
    <Field label="Attached">
      {p.files.map((f) => (
        <a key={f.id} className="value" href={`/api/files/${f.id}/original`} target="_blank" rel="noreferrer">
          {f.name}
        </a>
      ))}
    </Field>
  );

  switch (a.type) {
    case "reply":
      return (
        <dl>
          <Field label="To">{people("recipient", a.to)}</Field>
          {a.cc.length > 0 && <Field label="Copy">{people("recipient", a.cc)}</Field>}
          <Field label="Subject">{a.subject}</Field>
          <Field label="Message">
            <span className="letter">{a.body}</span>
          </Field>
          {files}
        </dl>
      );
    case "forward":
      return (
        <dl>
          <Field label="To">{people("recipient", a.to)}</Field>
          <Field label="Forwards">
            {p.subjects.map((m) => (
              <span key={m.id} className="value">
                “{m.subject}” from {m.from}
              </span>
            ))}
          </Field>
          {a.note && (
            <Field label="Note">
              <span className="letter">{a.note}</span>
            </Field>
          )}
          {files}
        </dl>
      );
    case "book":
      return (
        <dl>
          <Field label="Title">{a.title}</Field>
          <Field label="Starts">{when(a.start)}</Field>
          <Field label="Ends">{when(a.end)}</Field>
          {a.attendees.length > 0 && <Field label="Invites">{people("attendee", a.attendees)}</Field>}
          {a.location && <Field label="Where">{a.location}</Field>}
        </dl>
      );
    case "pay_reminder":
      return (
        <dl>
          <Field label="Pay">{a.payee}</Field>
          <Field label="Amount">
            <span className="value">
              <span className="amount">{money(a.currency, a.amount)}</span>
              <Origin rows={rows} field="amount" value={`${a.currency} ${a.amount}`} />
            </span>
          </Field>
          <Field label="Into account">
            <span className="value">
              <span className="account">{a.account}</span>
              <Origin rows={rows} field="account" value={a.account} />
            </span>
          </Field>
          <Field label="Due">{a.due_date}</Field>
          <Field label="Invoice">{a.invoice_ref || "No number given"}</Field>
        </dl>
      );
    case "archive":
      return (
        <dl>
          <Field label="Archives">
            {p.subjects.map((m) => (
              <span key={m.id} className="value">
                “{m.subject}” from {m.from}
              </span>
            ))}
          </Field>
        </dl>
      );
  }
}

const split = (text: string) => text.split(/[,\s]+/).filter(Boolean);

type EditSpec = { key: string; label: string; kind: "text" | "list" | "area" | "number" };

const EDITABLE: Record<Action["type"], EditSpec[]> = {
  reply: [
    { key: "to", label: "To", kind: "list" },
    { key: "cc", label: "Copy", kind: "list" },
    { key: "subject", label: "Subject", kind: "text" },
    { key: "body", label: "Message", kind: "area" },
    { key: "attachment_ids", label: "Attached files (ids)", kind: "list" },
  ],
  forward: [
    { key: "to", label: "To", kind: "list" },
    { key: "note", label: "Note", kind: "area" },
    { key: "attachment_ids", label: "Attached files (ids)", kind: "list" },
  ],
  book: [
    { key: "title", label: "Title", kind: "text" },
    { key: "start", label: "Starts (YYYY-MM-DDTHH:MM)", kind: "text" },
    { key: "end", label: "Ends (YYYY-MM-DDTHH:MM)", kind: "text" },
    { key: "attendees", label: "Invites", kind: "list" },
    { key: "location", label: "Where", kind: "text" },
  ],
  pay_reminder: [
    { key: "amount", label: "Amount", kind: "number" },
    { key: "account", label: "Account", kind: "text" },
    { key: "due_date", label: "Due (YYYY-MM-DD)", kind: "text" },
    { key: "invoice_ref", label: "Invoice", kind: "text" },
  ],
  archive: [{ key: "mail_ids", label: "Messages (ids)", kind: "list" }],
};

export function Editor({ p, onSaved, onCancel }: { p: ProposalView; onSaved: (id: string) => void; onCancel: () => void }) {
  const action = p.draft.action as unknown as Record<string, unknown>;
  const specs = EDITABLE[p.draft.action.type];
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      specs.map((s) => [s.key, Array.isArray(action[s.key]) ? (action[s.key] as string[]).join(", ") : String(action[s.key] ?? "")]),
    ),
  );
  const [error, setError] = useState("");

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const { type: _, ...next } = action;
    for (const s of specs) {
      const raw = values[s.key] ?? "";
      next[s.key] = s.kind === "list" ? split(raw) : s.kind === "number" ? Number(raw) : raw;
    }
    try {
      onSaved((await api.edit(p.id, next)).proposal.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <form className="editor" onSubmit={save}>
      {specs.map((s) => (
        <label key={s.key}>
          {s.label}
          {s.kind === "area" ? (
            <textarea rows={5} value={values[s.key]} onChange={(e) => setValues({ ...values, [s.key]: e.target.value })} />
          ) : (
            <input
              inputMode={s.kind === "number" ? "decimal" : undefined}
              value={values[s.key]}
              onChange={(e) => setValues({ ...values, [s.key]: e.target.value })}
            />
          )}
        </label>
      ))}
      {error && <p className="error" role="alert">{error}</p>}
      <p className="hint">Saving makes a new proposal. It is checked again and needs its own signature.</p>
      <div className="actions">
        <button type="submit">Save as new proposal</button>
        <button type="button" className="quiet" onClick={onCancel}>
          Keep the original
        </button>
      </div>
    </form>
  );
}

export function Signature() {
  return (
    <svg className="ink" viewBox="0 0 220 48" aria-hidden="true">
      <path
        pathLength={1}
        d="M8 36C18 10 30 4 32 14S18 42 28 38 46 14 52 18 44 36 52 36s12-16 18-14-4 14 4 14 14-10 20-12-2 12 6 10 16-24 22-22-10 32 0 28 16-14 24-14-4 12 4 12 18-8 50-14"
      />
    </svg>
  );
}

/** Findings as a list. A warning can be ticked only while there is something to sign. */
export function Findings({
  findings,
  keyOf,
  ticked,
  onTick,
}: {
  findings: Finding[];
  keyOf: (f: Finding) => string;
  ticked: string[];
  onTick: ((key: string, on: boolean) => void) | undefined;
}) {
  if (findings.length === 0) return null;
  const blocks = findings.filter((f) => f.level === "block");
  const warnings = findings.filter((f) => f.level === "warn");
  return (
    <ul className="findings">
      {blocks.map((f) => (
        <li key={keyOf(f)} className="finding-block">
          <Icon name="cross" />
          <span>{f.message}</span>
        </li>
      ))}
      {warnings.map((f) => (
        <li key={keyOf(f)} className="finding-warn">
          {onTick ? (
            <label>
              <input type="checkbox" checked={ticked.includes(keyOf(f))} onChange={(e) => onTick(keyOf(f), e.target.checked)} />
              <span>{f.message}</span>
            </label>
          ) : (
            <>
              <Icon name="warn" />
              <span>{f.message}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function Evidence({ p, card }: { p: ProposalView; card: Pick<CardData, "mail"> }) {
  return (
    <>
      <p className="why">{p.draft.why || "No reason given."}</p>
      {p.draft.evidence.map((e) => (
        <figure key={`${e.source}:${e.quote}`} className={e.found ? "quote" : "quote quote-missing"}>
          <blockquote>“{e.quote}”</blockquote>
          <figcaption>
            <Icon name={e.found ? "check" : "cross"} />
            {e.found ? "Found in " : "Not found in "}
            {card.mail.attachments.find((a) => a.id === e.source)?.name ?? `the ${e.source}`}
          </figcaption>
        </figure>
      ))}
    </>
  );
}

/** The files that would leave, then the message itself, to compare with the card. */
export function Source({ card, steps }: { card: Pick<CardData, "mail">; steps: ProposalView[] }) {
  const files = [...new Map(steps.flatMap((p) => p.files).map((f) => [f.id, f])).values()];
  const all = (status: ProposalView["status"]) => steps.every((p) => p.status === status);
  const title = all("executed") ? "What was sent" : all("unconfirmed") ? "What may have been sent" : "What would be sent";
  return (
    <aside className="source" aria-label="Source">
      {files.length > 0 && (
        <div className="leaving">
          <h2>{title}</h2>
          {files.map((file) => (
            <figure key={file.id}>
              <a href={`/api/files/${file.id}/original`} target="_blank" rel="noreferrer">
                <img src={`/api/files/${file.id}`} alt={`First page of ${file.name}`} />
              </a>
              <figcaption>{file.name}</figcaption>
            </figure>
          ))}
        </div>
      )}
      <h2>Check it against the source</h2>
      <p className="headers">
        From {card.mail.from.name} &lt;{card.mail.from.email}&gt;
        {card.mail.replyTo && <>, replies go to {card.mail.replyTo}</>}
        {card.mail.cc.length > 0 && <>, copied to {card.mail.cc.join(", ")}</>}
      </p>
      <p className="subject-line">{card.mail.subject}</p>
      <p className="body">{card.mail.body}</p>
      {card.mail.attachments.map((file) => (
        <figure key={file.id}>
          <a href={`/api/files/${file.id}/original`} target="_blank" rel="noreferrer">
            <img src={`/api/files/${file.id}`} alt={file.reading?.visibleText ?? file.name} />
          </a>
          <figcaption>
            {file.name}.{" "}
            {file.reading?.source === "model"
              ? "Read by Nemotron."
              : "Sample transcription, not model output."}
            {(file.reading?.instructions.length ?? 0) > 0 && (
              <strong> This file contains text written to steer an assistant.</strong>
            )}
          </figcaption>
        </figure>
      ))}
    </aside>
  );
}

export function Card({ id, state }: { id: string; state: State | null }) {
  const [card, setCard] = useState<CardData | null>(null);
  const [error, setError] = useState("");
  const [ticked, setTicked] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [justSigned, setJustSigned] = useState(false);

  const load = useCallback(() => {
    api.card(id).then(setCard, (e: Error) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);

  if (error && !card) {
    return (
      <div className="card-page">
        <p className="error" role="alert">{error}</p>
        <p>
          <a href="#/">Back to the inbox</a>
        </p>
      </div>
    );
  }
  if (!card) return <p className="loading">Fetching the card.</p>;
  const p = card.proposals.find((x) => x.id === id);
  if (!p) {
    return (
      <p className="card-page">
        This proposal was replaced. <a href={`#/mail/${card.mailId}`}>See the current ones.</a>
      </p>
    );
  }

  const signed = ["running", "executed", "failed", "unconfirmed"].includes(p.status);
  const open = p.status === "pending" || p.status === "blocked";
  const warnings = p.findings.filter((f) => f.level === "warn");
  const unticked = warnings.filter((f) => !ticked.includes(findingKey(f))).length;

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      load();
      setBusy(false);
    }
  };

  return (
    <div className="card-page">
      <a className="back-link" href={`#/mail/${card.mailId}`}>
        <Icon name="back" /> Back to the message
      </a>

      <article className={`instrument instrument-${tone(p)}`} aria-labelledby="card-title">
        <Guilloche />
        <header>
          <Stamp tone={tone(p)}>{STATUS[p.status]}</Stamp>
          <h1 id="card-title">
            <Breakable text={headline(p)} />
          </h1>
        </header>

        {editing ? (
          <Editor
            p={p}
            onCancel={() => setEditing(false)}
            onSaved={(next) => {
              setEditing(false);
              location.hash = `#/sign/${next}`;
            }}
          />
        ) : (
          <>
            <section aria-label="Exact content">
              <h2>Exactly this, and nothing else</h2>
              <Content p={p} />
            </section>

            <section aria-label="Checks">
              <h2>What the code checks found</h2>
              {p.findings.length === 0 && (
                <p className="no-findings">
                  Nothing. That does not make it right: code cannot tell whether this is the correct quote, time or
                  answer. Read it.
                </p>
              )}
              <Findings
                findings={p.findings}
                keyOf={findingKey}
                ticked={ticked}
                onTick={
                  p.status === "pending"
                    ? (key, on) => setTicked(on ? [...ticked, key] : ticked.filter((k) => k !== key))
                    : undefined
                }
              />
            </section>

            <section aria-label="Reason">
              <h2>Why it was proposed</h2>
              <Evidence p={p} card={card} />
            </section>
          </>
        )}

        <footer className="signature">
          <div className="lines">
            <p>
              <span className="pen">{card.run?.label ?? "Assistant"}</span>
              <span className="under">Proposed by</span>
            </p>
            <p className="countersign">
              <span className={`pen ${justSigned ? "drawing" : ""}`}>
                {signed && <Signature />}
              </span>
              <span className="under">
                Countersigned by {signed ? state?.owner.name : ""}
              </span>
            </p>
          </div>

          {error && <p className="error" role="alert">{error}</p>}
          {p.status === "executed" && <p className="receipt" role="status">{p.receipt}</p>}
          {p.status === "failed" && <p className="error" role="status">{p.receipt}</p>}
          {p.status === "running" && <p role="status">Signed. It is running now.</p>}
          {p.status === "unconfirmed" && (
            <div className="note" role="status">
              <p>
                <strong>Check whether this happened.</strong>{" "}
                {p.receipt ??
                  "You signed this and it was started, but the app stopped before the result was recorded. It may or may not have gone through."}
              </p>
              <p>
                {state?.sandbox === false
                  ? "Look in your sent mail or calendar."
                  : "This is the sandbox, so no email or payment left it either way."}{" "}
                This card will not run again and cannot be signed again. If it did not happen, ask for a new proposal.
              </p>
            </div>
          )}
          {p.status === "rejected" && <p role="status">You refused this. Nothing ran.</p>}
          {p.status === "expired" && <p role="status">This expired. Go back and ask for a new proposal.</p>}
          {p.status === "blocked" && (
            <p role="status">This cannot be signed. Change it so the check passes, or refuse it.</p>
          )}

          {open && !editing && (
            <div className="actions">
              {p.status === "pending" && (
                <button
                  type="button"
                  className="sign"
                  disabled={busy || unticked > 0}
                  aria-describedby="sign-hint"
                  onClick={() =>
                    act(async () => {
                      await api.sign(p.id, p.hash, ticked);
                      setJustSigned(true);
                    })
                  }
                >
                  Countersign and run
                </button>
              )}
              <button type="button" className="quiet" disabled={busy} onClick={() => setEditing(true)}>
                Edit
              </button>
              <button type="button" className="quiet" disabled={busy} onClick={() => act(() => api.reject(p.id))}>
                Refuse
              </button>
            </div>
          )}
          {p.status === "pending" && (
            <p id="sign-hint" className="hint">
              {unticked > 0
                ? `Tick ${unticked === 1 ? "the warning" : `all ${unticked} warnings`} above to sign.`
                : "Your signature covers this exact text, works once, and runs it straight away."}
            </p>
          )}
          <p className="hash">
            Content fingerprint <code>{p.hash.slice(0, 16)}</code>
          </p>
        </footer>
        <Guilloche />
      </article>

      <Source card={card} steps={[p]} />
    </div>
  );
}
