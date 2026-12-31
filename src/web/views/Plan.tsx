/** The card for a job with several steps: every step in full, in order, and one signature. */
import { useCallback, useEffect, useState } from "react";
import { planFindingKey, stepFindingKey } from "../../core/findings";
import { api, type CardData, type ProposalView, type State } from "../api";
import { Breakable, Guilloche, Icon, Stamp } from "../ui";
import { headline, PLAN_STATUS, STATUS } from "../words";
import { Content, Editor, Evidence, Findings, Signature, Source } from "./Card";
import { planTone, tone } from "./Inbox";

const isOpen = (p: ProposalView) => p.status === "pending" || p.status === "blocked";

export function Plan({ id, state }: { id: string; state: State | null }) {
  const [card, setCard] = useState<CardData | null>(null);
  const [error, setError] = useState("");
  const [ticked, setTicked] = useState<string[]>([]);
  const [editing, setEditing] = useState("");
  const [busy, setBusy] = useState(false);
  const [justSigned, setJustSigned] = useState(false);

  const load = useCallback(() => api.plan(id).then(setCard, (e: Error) => setError(e.message)), [id]);
  useEffect(() => void load(), [load]);

  const plan = card?.plans.find((x) => x.id === id);
  if (!card || !plan) {
    if (!card && !error) return <p className="loading">Fetching the card.</p>;
    return (
      <div className="card-page">
        <p className={error ? "error" : ""} role={error ? "alert" : undefined}>
          {error || "This card was replaced."}
        </p>
        <p>
          <a href={card ? `#/mail/${card.mailId}` : "#/"}>Back to the inbox</a>
        </p>
      </div>
    );
  }

  const waiting = plan.steps.filter((p) => p.status === "pending");
  const keys = [
    ...(waiting.length ? plan.findings.filter((f) => f.level === "warn").map(planFindingKey) : []),
    ...waiting.flatMap((p) => p.findings.filter((f) => f.level === "warn").map((f) => stepFindingKey(p.id, f))),
  ];
  const unticked = keys.filter((k) => !ticked.includes(k)).length;
  const signable = plan.status === "pending" || plan.status === "stopped";
  const signed = plan.steps.some((p) => ["running", "executed", "failed", "unconfirmed"].includes(p.status));
  const separate = card.proposals.filter((p) => isOpen(p) && !plan.steps.some((s) => s.id === p.id));
  const tick = (key: string, on: boolean) => setTicked(on ? [...ticked, key] : ticked.filter((k) => k !== key));

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      await load();
      setBusy(false);
    }
  };

  return (
    <div className="card-page">
      <a className="back-link" href={`#/mail/${card.mailId}`}>
        <Icon name="back" /> Back to the message
      </a>

      <article className={`instrument instrument-${planTone(plan)}`} aria-labelledby="card-title">
        <Guilloche />
        <header>
          <Stamp tone={planTone(plan)}>{PLAN_STATUS[plan.status]}</Stamp>
          <h1 id="card-title">{plan.steps.length} steps, one signature</h1>
          <p className="why">
            They run in this order, one at a time. If a step fails or a check finds something new, the rest stop.
          </p>
        </header>

        {plan.findings.length > 0 && (
          <section aria-label="Checks on the steps together">
            <h2>What the checks found about the steps together</h2>
            <Findings findings={plan.findings} keyOf={planFindingKey} ticked={ticked} onTick={signable ? tick : undefined} />
          </section>
        )}

        <ol className="steps" aria-label="Steps">
          {plan.steps.map((p, i) => (
            <li key={p.id} className={isOpen(p) ? "" : "step-over"}>
              <div className="step-head">
                <span className="step-number" aria-hidden="true">
                  {i + 1}
                </span>
                <h2>
                  <Breakable text={headline(p)} />
                </h2>
                {(p.status !== "pending" || plan.status === "stopped") && (
                  <Stamp tone={tone(p)}>{p.status === "pending" ? "Not run" : STATUS[p.status]}</Stamp>
                )}
              </div>
              {editing === p.id ? (
                <Editor
                  p={p}
                  onCancel={() => setEditing("")}
                  onSaved={() => {
                    setEditing("");
                    void load();
                  }}
                />
              ) : (
                <>
                  <Content p={p} />
                  <Findings
                    findings={p.findings}
                    keyOf={(f) => stepFindingKey(p.id, f)}
                    ticked={ticked}
                    onTick={signable && p.status === "pending" ? tick : undefined}
                  />
                  {p.receipt && <p className={p.status === "executed" ? "receipt" : "error"}>{p.receipt}</p>}
                  <details className="step-why">
                    <summary>Why it was proposed</summary>
                    <Evidence p={p} card={card} />
                  </details>
                  {isOpen(p) && (
                    <div className="actions">
                      <button type="button" className="quiet" disabled={busy} onClick={() => setEditing(p.id)}>
                        Edit step {i + 1}
                      </button>
                      <button type="button" className="quiet" disabled={busy} onClick={() => act(() => api.reject(p.id))}>
                        Refuse step {i + 1}
                      </button>
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ol>

        {separate.length > 0 && (
          <section aria-label="Not on this card">
            <h2>Not covered by this signature</h2>
            <ul className="separate">
              {separate.map((p) => (
                <li key={p.id}>
                  <a href={`#/sign/${p.id}`}>
                    <Breakable text={headline(p)} />
                  </a>
                  <span>
                    {p.status === "blocked"
                      ? "Blocked, so it is left out."
                      : p.draft.action.type === "pay_reminder"
                        ? "Money always gets its own card."
                        : "It has its own card."}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <footer className="signature">
          <div className="lines">
            <p>
              <span className="pen">{card.run?.label ?? "Assistant"}</span>
              <span className="under">Proposed by</span>
            </p>
            <p className="countersign">
              <span className={`pen ${justSigned ? "drawing" : ""}`}>{signed && <Signature />}</span>
              <span className="under">Countersigned by {signed ? state?.owner.name : ""}</span>
            </p>
          </div>

          {error && <p className="error" role="alert">{error}</p>}
          {plan.note && <p className="note" role="status">{plan.note}</p>}
          {plan.status === "done" && <p className="receipt" role="status">Every step ran.</p>}
          {plan.status === "running" && <p role="status">Signed. It is running now.</p>}
          {plan.status === "closed" && <p role="status">Nothing on this card is left to sign.</p>}
          {plan.status === "blocked" && (
            <p role="status">This cannot be signed yet. Change or refuse the step that is blocked.</p>
          )}

          {signable && !editing && (
            <>
              <div className="actions">
                <button
                  type="button"
                  className="sign"
                  disabled={busy || unticked > 0}
                  aria-describedby="sign-hint"
                  onClick={() =>
                    act(async () => {
                      await api.signPlan(plan.id, plan.hash, ticked);
                      setJustSigned(true);
                    })
                  }
                >
                  {waiting.length === 1 ? "Countersign and run this step" : `Countersign and run ${waiting.length} steps`}
                </button>
              </div>
              <p id="sign-hint" className="hint">
                {unticked > 0
                  ? `Tick ${unticked === 1 ? "the warning" : `all ${unticked} warnings`} above to sign.`
                  : "Your signature covers these exact steps in this order. Changing any of them cancels it."}
              </p>
            </>
          )}
          <p className="hash">
            Fingerprint of the whole card <code>{plan.hash.slice(0, 16)}</code>
          </p>
        </footer>
        <Guilloche />
      </article>

      <Source card={card} steps={plan.steps} />
    </div>
  );
}
