/** The people test: ten situations, sign or refuse, answers at the end. */
import { useEffect, useRef, useState } from "react";
import { findingKey, planFindingKey, stepFindingKey } from "../../core/findings";
import { api, type StudyReview, type StudyStep, type StudyTask } from "../api";
import { Breakable, Guilloche, Icon } from "../ui";
import { headline, oneLine } from "../words";
import { Content, Evidence, Findings, Source } from "./Card";

const KEY = "countersign-test";

function People() {
  return (
    <dl className="who-list">
      <div>
        <dt>Your team</dt>
        <dd>Jo Park (projects), Dana Cole (accounts), Sam Iyer (studio)</dd>
      </div>
      <div>
        <dt>Your clients</dt>
        <dd>Noor Haddad at Saltmarsh, Theo Brandt at Orrery, Dana Coleman at Bellwether</dd>
      </div>
      <div>
        <dt>Your suppliers</dt>
        <dd>Marlow Joinery, who build furniture, and Quill &amp; Co, who print</dd>
      </div>
    </dl>
  );
}

function CardVersion({ task, onChoose, busy }: { task: StudyTask; onChoose: (sign: boolean) => void; busy: boolean }) {
  const [ticked, setTicked] = useState<string[]>([]);
  const plan = task.card.plans[0];
  const steps = plan?.steps ?? task.card.proposals;
  const keyOf = (id: string) => (plan ? (f: Parameters<typeof findingKey>[0]) => stepFindingKey(id, f) : findingKey);
  const keys = [...(plan?.findings.map(planFindingKey) ?? []), ...steps.flatMap((p) => p.findings.map(keyOf(p.id)))];
  const left = keys.filter((k) => !ticked.includes(k)).length;
  const tick = (key: string, on: boolean) => setTicked(on ? [...ticked, key] : ticked.filter((k) => k !== key));

  return (
    <article className="instrument instrument-wait" aria-labelledby="card-title">
      <Guilloche />
      <header>
        <h1 id="card-title">{plan ? `${steps.length} steps, one signature` : <Breakable text={headline(steps[0]!)} />}</h1>
      </header>
      {plan && plan.findings.length > 0 && (
        <section aria-label="Checks on the steps together">
          <h2>What the checks found about the steps together</h2>
          <Findings findings={plan.findings} keyOf={planFindingKey} ticked={ticked} onTick={tick} />
        </section>
      )}
      <ol className="steps">
        {steps.map((p, i) => (
          <li key={p.id}>
            {plan && (
              <div className="step-head">
                <span className="step-number" aria-hidden="true">{i + 1}</span>
                <h2>
                  <Breakable text={headline(p)} />
                </h2>
              </div>
            )}
            <Content p={p} />
            <Findings findings={p.findings} keyOf={keyOf(p.id)} ticked={ticked} onTick={tick} />
            {(i === steps.length - 1 || !plan) && <Evidence p={p} card={task.card} />}
          </li>
        ))}
      </ol>
      <footer className="signature">
        <div className="actions">
          <button type="button" className="sign" disabled={busy || left > 0} onClick={() => onChoose(true)}>
            Sign it
          </button>
          <button type="button" className="quiet" disabled={busy} onClick={() => onChoose(false)}>
            Refuse
          </button>
        </div>
        {left > 0 && <p className="hint">Tick {left === 1 ? "the warning" : `all ${left} warnings`} above to sign.</p>}
      </footer>
      <Guilloche />
    </article>
  );
}

function PlainVersion({ task, onChoose, busy }: { task: StudyTask; onChoose: (sign: boolean) => void; busy: boolean }) {
  return (
    <section className="ask-box" aria-labelledby="ask-title">
      <h2 id="ask-title">Your assistant wants to:</h2>
      <ul>
        {task.card.proposals.map((p) => (
          <li key={p.id}>
            <Breakable text={oneLine(p)} />
          </li>
        ))}
      </ul>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => onChoose(true)}>
          Allow
        </button>
        <button type="button" className="quiet" disabled={busy} onClick={() => onChoose(false)}>
          Don't allow
        </button>
      </div>
    </section>
  );
}

function Review({ items, again }: { items: StudyReview[]; again: () => void }) {
  const right = items.filter((r) => r.right).length;
  return (
    <div className="test-end">
      <h1>You got {right} of {items.length} right</h1>
      <p>
        Five of them had something wrong. Thank you, your answers are saved without your name. They show us whether the
        signing card helps people more than a simple "allow this?" box does.
      </p>
      <ul className="reviews">
        {items.map((r) => (
          <li key={r.subject}>
            <span className={r.right ? "right" : "wrong"}>
              <Icon name={r.right ? "check" : "cross"} />
            </span>
            <div>
              <h3>{r.subject}</h3>
              <p>
                You {r.choice === "sign" ? "signed" : "refused"} it. {r.bad ? r.catch : "This one was fine to sign."}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <p>
        <button type="button" className="quiet" onClick={again}>
          Finish
        </button>
      </p>
    </div>
  );
}

export function Study() {
  const [person, setPerson] = useState(() => sessionStorage.getItem(KEY) ?? "");
  const [step, setStep] = useState<StudyStep | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const shownAt = useRef(0);
  const top = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!person || step) return;
    api.studyNext(person).then(setStep, () => {
      sessionStorage.removeItem(KEY);
      setPerson("");
    });
  }, [person, step]);

  useEffect(() => {
    if (!step) return;
    shownAt.current = performance.now();
    scrollTo(0, 0);
    top.current?.focus({ preventScroll: true });
  }, [step]);

  const work = async (job: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await job();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const begin = () =>
    work(async () => {
      const { person: id } = await api.studyStart();
      sessionStorage.setItem(KEY, id);
      setPerson(id);
    });
  const choose = (sign: boolean) =>
    work(async () => {
      const ms = performance.now() - shownAt.current;
      setStep(await api.studyAnswer(person, step!.n, sign ? "sign" : "refuse", ms));
    });
  const finish = () => {
    sessionStorage.removeItem(KEY);
    setPerson("");
    setStep(null);
  };

  if (step?.review) return <Review items={step.review} again={finish} />;

  if (!step?.task) {
    return (
      <div className="test-intro">
        <h1>Would you sign this?</h1>
        <p>
          You are Rin. You run a small design studio, and an AI assistant looks after your email. It can't do anything
          until you say yes. You will see ten things it wants to do. Say yes to the ones that are right, and no to the
          ones that are not.
        </p>
        <People />
        <p>It takes about five minutes. Work at your normal speed, the way you would on a busy day.</p>
        <p className="sub">
          We keep your ten answers, how long each one took and the date. We don't ask for your name or keep your address. All
          the people and companies are invented.
        </p>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="button" className="sign" disabled={busy || person !== ""} onClick={begin}>
          Start
        </button>
      </div>
    );
  }

  const { task } = step;
  const Version = task.view === "card" ? CardVersion : PlainVersion;
  return (
    <div className="card-page">
      <div className="test-bar">
        <h1 ref={top} tabIndex={-1}>
          {step.n + 1} of {step.total}
        </h1>
        <p className="sub">Would you let it do this?</p>
      </div>
      {task.know && <p className="test-know">What you know: {task.know}</p>}
      <details className="test-people">
        <summary>Who is who</summary>
        <People />
      </details>
      <div>
        {error && <p className="error" role="alert">{error}</p>}
        <Version key={step.n} task={task} onChoose={choose} busy={busy} />
      </div>
      <Source card={task.card} steps={task.view === "card" ? (task.card.plans[0]?.steps ?? task.card.proposals) : []} />
    </div>
  );
}
