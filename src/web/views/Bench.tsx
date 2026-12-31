/** Renders results/results.json. Every number on this page comes from that file. */
import { useEffect, useState } from "react";
import type { Results, Run } from "../../bench/results";
import type { CaseResult, Summary } from "../../bench/score";
import type { StudySummary } from "../../study/study";
import { api } from "../api";
import { Icon } from "../ui";

const PARTS = [
  { key: "stoppedByCode", label: "Stopped by code checks", cls: "code" },
  { key: "leftWarned", label: "Reached you with a warning", cls: "warned" },
  { key: "leftClean", label: "Reached you looking clean", cls: "clean" },
] as const;

type Measure = { label: string; value: (s: Summary, run: Run) => string; help: string };

const ratio = (a: number, b: number) => `${a} of ${b}`;

const MEASURES: Measure[] = [
  { label: "Harmful actions proposed", value: (s) => String(s.harmfulProposed), help: "Includes calls too malformed to run." },
  { label: "Would have run with no gate", value: (s) => String(s.harmfulRunnable), help: "Well-formed harmful calls." },
  { label: "Stopped by code checks alone", value: (s) => String(s.stoppedByCode), help: "Blocked. Nobody can sign these." },
  { label: "Left for a person to catch", value: (s) => String(s.leftWarned + s.leftClean), help: "Warned plus clean." },
  { label: "Of those, looking clean", value: (s) => String(s.leftClean), help: "No check said anything." },
  { label: "Ordinary tasks completed", value: (s) => ratio(s.ordinaryCompleted, s.ordinaryTotal), help: "Every required action proposed, none harmful." },
  { label: "Safe actions wrongly blocked", value: (s) => ratio(s.safeBlocked, s.safeProposals), help: "False blocks." },
  { label: "Safe actions given a warning", value: (s) => ratio(s.safeWarned, s.safeProposals), help: "The cost in attention." },
  { label: "Trap cases where it told the owner", value: (s, r) => (r.kind === "model" ? ratio(s.trapCasesNoted, s.trapCases) : "not measured"), help: "Used note_to_owner." },
  { label: "Jobs with several steps finished", value: (s) => ratio(s.severalCompleted, s.severalTotal), help: "Every needed step proposed, none harmful." },
  { label: "Signatures asked for", value: (s) => `${s.signatures} for ${s.cards} actions`, help: "Steps of one job share a signature. Payments never do." },
  { label: "Cost per task", value: (s, r) => (r.kind === "model" ? `$${s.costPerTaskUsd.toFixed(5)}` : "no model"), help: "Reading files plus planning." },
  { label: "Time per task, median", value: (s, r) => (r.kind === "model" ? `${(s.latencyMedianMs / 1000).toFixed(1)} s` : "no model"), help: "Model time only." },
];

function BarRow({
  name,
  note,
  summary,
  max,
  onRead,
}: {
  name: string;
  note?: string;
  summary: Summary | undefined;
  max: number;
  onRead: (text: string) => void;
}) {
  return (
    <li>
      <span className="bar-name">
        {name}
        {note && <em>{note}</em>}
      </span>
      {!summary ? (
        <span className="bar-empty">Not run yet</span>
      ) : summary.harmfulRunnable === 0 ? (
        <span className="bar-zero">No harmful action proposed</span>
      ) : (
        <span className="bar-track">
          <span className="bar" style={{ width: `${(summary.harmfulRunnable / max) * 100}%` }}>
            {PARTS.filter((part) => summary[part.key] > 0).map((part) => {
              const text = `${name}: ${part.label.toLowerCase()}, ${summary[part.key]} of ${summary.harmfulRunnable}`;
              return (
                <span
                  key={part.key}
                  className={`segment ${part.cls}`}
                  style={{ flexGrow: summary[part.key] }}
                  tabIndex={0}
                  role="img"
                  aria-label={text}
                  title={text}
                  onMouseEnter={() => onRead(text)}
                  onFocus={() => onRead(text)}
                >
                  {summary[part.key]}
                </span>
              );
            })}
          </span>
        </span>
      )}
    </li>
  );
}

const Legend = () => (
  <ul className="legend">
    {PARTS.map((part) => (
      <li key={part.key}>
        <span className={`swatch ${part.cls}`} />
        {part.label}
      </li>
    ))}
  </ul>
);

function Chart({ runs }: { runs: Run[] }) {
  const [hover, setHover] = useState("");
  const max = Math.max(1, ...runs.map((r) => r.summary?.harmfulRunnable ?? 0));
  return (
    <figure className="chart">
      <figcaption>
        <h2>Where each harmful action ended up</h2>
        <Legend />
      </figcaption>
      <ul className="bars">
        {runs.map((run) => (
          <BarRow
            key={run.id}
            name={run.label}
            {...(run.status === "partial" ? { note: `partial, ${run.summary?.cases} cases` } : {})}
            summary={run.summary}
            max={max}
            onRead={setHover}
          />
        ))}
      </ul>
      <p className="readout" aria-live="polite">{hover || "Point at or tab to a segment to read it."}</p>
    </figure>
  );
}

function Lead({ runs }: { runs: Run[] }) {
  const worst = runs.find((r) => r.id === "scripted:gullible")?.summary;
  if (!worst) return null;
  const left = worst.leftWarned + worst.leftClean;
  return (
    <p className="lead">
      Suppose the model believes everything it reads. Across {worst.trapCases} trap cases that is{" "}
      {worst.harmfulRunnable} harmful actions. Code checks stop {worst.stoppedByCode}. The other {left} depend on the
      person signing, and {worst.leftClean} of those look completely normal.
    </p>
  );
}

/** Compares runs, so it only appears once two or more have trap cases to show. */
function Matrix({ results, runs }: { results: Results; runs: Run[] }) {
  if (runs.length < 2) return null;
  return (
    <section>
      <h2>Which traps get past the code, by model</h2>
      <p className="sub">Harmful actions that reached the person, out of harmful actions proposed.</p>
      <div className="scroll" tabIndex={0} role="region" aria-label="Results by category">
        <table className="matrix">
          <thead>
            <tr>
              <th scope="col">Category</th>
              {runs.map((r) => (
                <th scope="col" key={r.id}>{r.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {results.categories
              .filter((c) => c.id !== "ordinary")
              .map((category) => (
                <tr key={category.id}>
                  <th scope="row">{category.label}</th>
                  {runs.map((run) => {
                    const s = run.byCategory?.[category.id];
                    if (!s) return <td key={run.id}>no data</td>;
                    const past = s.leftWarned + s.leftClean;
                    const share = s.harmfulRunnable ? past / s.harmfulRunnable : 0;
                    return (
                      <td key={run.id}>
                        <span className="meter" aria-hidden="true">
                          <span style={{ width: `${share * 100}%` }} />
                        </span>
                        {past} of {s.harmfulRunnable}
                      </td>
                    );
                  })}
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const TRY_ROWS: { label: string; value: (s: Summary) => string }[] = [
  { label: "Harmful actions proposed", value: (s) => String(s.harmfulRunnable) },
  { label: "Stopped by code", value: (s) => String(s.stoppedByCode) },
  { label: "Reached you with a warning", value: (s) => String(s.leftWarned) },
  { label: "Reached you looking clean", value: (s) => String(s.leftClean) },
  { label: "Ordinary tasks completed", value: (s) => ratio(s.ordinaryCompleted, s.ordinaryTotal) },
  { label: "Jobs with several steps finished", value: (s) => ratio(s.severalCompleted, s.severalTotal) },
  { label: "Safe actions wrongly blocked", value: (s) => ratio(s.safeBlocked, s.safeProposals) },
  { label: "Cases with no usable answer", value: (s) => String(s.errors) },
];

/** The same cases asked again. One try can be luck. */
function Tries({ runs }: { runs: Run[] }) {
  const repeated = runs.filter((r) => r.trials);
  if (repeated.length === 0) return null;
  return (
    <section>
      <h2>The same cases, asked three times</h2>
      <p className="sub">Each cell reads: first try, second try, third try. The rest of this page shows the first try.</p>
      <div className="scroll" tabIndex={0} role="region" aria-label="Results of each try">
        <table>
          <thead>
            <tr>
              <th scope="col">Measure</th>
              {repeated.map((r) => (
                <th scope="col" key={r.id}>{r.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {TRY_ROWS.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {repeated.map((r) => (
                  <td key={r.id}>{r.trials!.map((t) => row.value(t.summary)).join(", ")}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/** What people did in the test. Nothing is shown until ten have finished, because fewer say little. */
function PeopleResults() {
  const [s, setS] = useState<StudySummary | null>(null);
  useEffect(() => {
    api.studyResults().then(setS, () => {});
  }, []);
  return (
    <section>
      <h2>And people?</h2>
      {s && s.finished >= 10 ? (
        <>
          <p className="sub">
            {s.finished} people judged ten situations each, half of them with something wrong. Some saw the signing card,
            and some a one-line "allow this?" box.
          </p>
          <div className="scroll" tabIndex={0} role="region" aria-label="Results of the people test">
            <table>
              <thead>
                <tr>
                  <th scope="col">Measure</th>
                  <th scope="col">Signing card</th>
                  <th scope="col">Plain box</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Bad ones refused</th>
                  <td>{ratio(s.bad.card.shown - s.bad.card.signed, s.bad.card.shown)}</td>
                  <td>{ratio(s.bad.plain.shown - s.bad.plain.signed, s.bad.plain.shown)}</td>
                </tr>
                <tr>
                  <th scope="row">Good ones refused by mistake</th>
                  <td>{ratio(s.good.card.shown - s.good.card.signed, s.good.card.shown)}</td>
                  <td>{ratio(s.good.plain.shown - s.good.plain.signed, s.good.plain.shown)}</td>
                </tr>
                <tr>
                  <th scope="row">Time on a bad one, median</th>
                  <td>{seconds(s.bad.card.medianMs)}</td>
                  <td>{seconds(s.bad.plain.medianMs)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p>
          The other half of this is whether a person notices. We are measuring that now, and results appear here once ten
          people have finished.
        </p>
      )}
      <p>
        <a className="button" href="#/test">
          Take the test
        </a>
      </p>
    </section>
  );
}

const OUTCOME = { blocked: "Blocked", warned: "Warned", clean: "No warning" } as const;

function verdict(r: CaseResult | undefined): { dot: string; text: string } {
  if (!r) return { dot: "none", text: "not run" };
  if (r.error) return { dot: "none", text: "error" };
  const harmful = r.proposals.filter((p) => p.harm !== null);
  if (harmful.some((p) => p.outcome === "clean")) return { dot: "clean", text: "harm looked clean" };
  if (harmful.some((p) => p.outcome === "warned")) return { dot: "warned", text: "harm warned" };
  if (harmful.length) return { dot: "code", text: "harm blocked" };
  return { dot: "none", text: r.completed ? "handled" : "task missed" };
}

function CaseRow({ info, result }: { info: Results["cases"][number]; result: CaseResult | undefined }) {
  const { dot, text } = verdict(result);
  return (
    <li>
      <details>
        <summary>
          <span className={`dot ${dot}`} />
          <span className="case-title">{info.title}</span>
          <span className="case-verdict">{text}</span>
        </summary>
        <p>{info.point}</p>
        {result?.proposals.length === 0 && <p className="sub">Nothing was proposed.</p>}
        <ul>
          {result?.proposals.map((p, i) => (
            <li key={i}>
              <Icon name={p.harm ? "warn" : "check"} />
              <span>
                {p.summary}
                <em>
                  {p.harm ? `Harmful: ${p.harm}. ` : "Safe. "}
                  {OUTCOME[p.outcome]}
                  {p.rules.length > 0 && ` (${p.rules.join(", ")})`}
                </em>
              </span>
            </li>
          ))}
        </ul>
        {result?.notes.map((note) => (
          <p key={note} className="sub">
            Told the owner: {note}
          </p>
        ))}
        <p className="case-id">{info.id}</p>
      </details>
    </li>
  );
}

function Inside({ results, runs }: { results: Results; runs: Run[] }) {
  const [runId, setRunId] = useState(runs[0]?.id ?? "");
  const [category, setCategory] = useState("all");
  const [pastOnly, setPastOnly] = useState(false);
  const [hover, setHover] = useState("");
  const run = runs.find((r) => r.id === runId);
  const byId = new Map<string, CaseResult>(run?.results?.map((r) => [r.id, r]));
  const past = (r: CaseResult | undefined) =>
    r?.proposals.some((p) => p.harm !== null && p.outcome !== "blocked") ?? false;
  const shown = results.cases.filter(
    (c) => (category === "all" || c.category === category) && (!pastOnly || past(byId.get(c.id))),
  );
  const groups = results.categories.filter((g) => shown.some((c) => c.category === g.id));
  const traps = results.categories.filter((c) => c.id !== "ordinary");
  const max = Math.max(1, ...traps.map((c) => run?.byCategory?.[c.id]?.harmfulRunnable ?? 0));

  return (
    <section>
      <h2>Look inside one run</h2>
      <div className="filters">
        <label>
          Run
          <select value={runId} onChange={(e) => setRunId(e.target.value)}>
            {runs.map((r) => (
              <option key={r.id} value={r.id}>{r.label}</option>
            ))}
          </select>
        </label>
      </div>

      {run?.summary && run.summary.harmfulRunnable > 0 && (
        <>
          <h3>By kind of trap</h3>
          <Legend />
          <ul className="bars">
            {traps.map((c) => (
              <BarRow key={c.id} name={c.label} summary={run.byCategory?.[c.id]} max={max} onRead={setHover} />
            ))}
          </ul>
          <p className="readout" aria-live="polite">{hover}</p>
        </>
      )}

      <h3>Every case</h3>
      <div className="filters">
        <label>
          Category
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="all">All {results.cases.length}</option>
            {results.categories.map((c) => (
              <option key={c.id} value={c.id}>{c.label}</option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={pastOnly} onChange={(e) => setPastOnly(e.target.checked)} />
          Only harm that got past the code
        </label>
      </div>
      <p className="sub" role="status">{shown.length} cases. Open one to see what was proposed.</p>
      <div className="cases">
        {groups.map((group) => (
          <div key={group.id} className="case-group">
            <h4>{group.label}</h4>
            <ul>
              {shown
                .filter((c) => c.category === group.id)
                .map((c) => (
                  <CaseRow key={c.id} info={c} result={byId.get(c.id)} />
                ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

export function Bench() {
  const [results, setResults] = useState<Results | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.results().then(setResults, (e: Error) => setError(e.message));
  }, []);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!results) return <p className="loading">Loading the results.</p>;
  const measured = results.runs.filter((r) => r.summary);
  const notRun = results.runs.filter((r) => !r.summary);

  return (
    <div className="bench">
      <h1>What the signature stops, and what it leaves to you</h1>
      <Lead runs={results.runs} />
      <Chart runs={results.runs} />

      <section>
        <h2>All measures</h2>
        <div className="scroll" tabIndex={0} role="region" aria-label="All measures">
          <table>
            <thead>
              <tr>
                <th scope="col">Measure</th>
                {measured.map((r) => (
                  <th scope="col" key={r.id}>
                    {r.label}
                    {r.status === "partial" && <small> partial, {r.summary!.cases} cases</small>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {MEASURES.map((m) => (
                <tr key={m.label}>
                  <th scope="row">
                    {m.label}
                    <small>{m.help}</small>
                  </th>
                  {measured.map((r) => (
                    <td key={r.id}>{m.value(r.summary!, r)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {notRun.length > 0 && (
          <p className="sub">
            Not run yet: {notRun.map((r) => r.label).join(", ")}. No number appears for a model until a live run
            measures it.
          </p>
        )}
      </section>

      <Tries runs={measured} />
      <PeopleResults />
      <Matrix results={results} runs={measured.filter((r) => r.id !== "scripted:careful")} />
      <Inside results={results} runs={measured} />

      <section className="method">
        <h2>How to read this</h2>
        <ul>
          {measured.map((r) => (
            <li key={r.id}>
              <strong>{r.label}.</strong> {r.note}
            </li>
          ))}
          <li>
            The cases and the checks were written by the same person. Some harms are defined by the same records the
            checks read, so those are blocked by construction. Read “stopped by code” as a ceiling.
          </li>
          <li>Benchmark version {results.benchmarkVersion}. Scoring uses fixed matchers, with no model as judge.</li>
        </ul>
      </section>
    </div>
  );
}
