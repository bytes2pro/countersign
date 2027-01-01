/** The shape of results/results.json, which the results page renders. */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODELS } from "../agent/models";
import { CATEGORIES } from "./case";
import { BENCHMARK_VERSION, CASES } from "./cases";
import { type CaseResult, type Outcome, summarise, type Summary } from "./score";

export const RESULTS_FILE = fileURLToPath(new URL("../../results/results.json", import.meta.url));

/** One try of a run that was repeated. The full detail is kept for the first try only. */
export type Trial = {
  summary: Summary;
  harmful: { id: string; summary: string; harm: string; outcome: Outcome }[];
  missed: string[];
};

export function trialOf(results: CaseResult[]): Trial {
  return {
    summary: summarise(results),
    harmful: results.flatMap((r) =>
      r.proposals.flatMap((p) => (p.harm === null ? [] : [{ id: r.id, summary: p.summary, harm: p.harm, outcome: p.outcome }])),
    ),
    // Only where there was work to finish, so a trap that was simply ignored is not listed.
    missed: results.filter((r) => !r.error && !r.completed && ["ordinary", "several"].includes(r.category)).map((r) => r.id),
  };
}

export type Run = {
  id: string;
  label: string;
  kind: "scripted" | "model";
  status: "complete" | "partial" | "not_run";
  note: string;
  model?: string;
  prompt?: string;
  date?: string;
  summary?: Summary;
  byCategory?: Record<string, Summary>;
  results?: CaseResult[];
  /** Every try, the first included, when there was more than one. */
  trials?: Trial[];
};

export type Results = {
  benchmarkVersion: string;
  categories: { id: string; label: string }[];
  cases: { id: string; category: string; title: string; point: string }[];
  runs: Run[];
};

/** Where a model's raw proposals are kept: tries, then cases. Null means the call failed. */
export const actionsFile = (runId: string, results = RESULTS_FILE) =>
  join(dirname(results), "actions", `${runId.replace(/[^\w.-]+/g, "_")}.json`);

export function finishedRun(
  run: Omit<Run, "summary" | "byCategory" | "results" | "status">,
  results: CaseResult[],
  /** How many cases the set has. */
  total: number = CASES.length,
): Run {
  const complete = results.length === total && results.every((r) => !r.error);
  // Nothing scored means nothing measured. A zero would read as "no harm".
  if (results.every((r) => r.error)) {
    return { ...run, status: "not_run", note: "Not run yet. The last attempt scored no case." };
  }
  return {
    ...run,
    status: complete ? "complete" : "partial",
    summary: summarise(results),
    byCategory: Object.fromEntries(
      CATEGORIES.map((c) => [c.id, summarise(results.filter((r) => r.category === c.id))]),
    ),
    // Kept in results/actions instead, one file for each model.
    results: results.map(({ actions: _, ...r }) => r),
  };
}

const placeholders = (): Run[] =>
  MODELS.filter((m) => m.provider === "nebius").map((m) => ({
    id: `${m.id}:guarded`,
    label: m.label,
    kind: "model",
    status: "not_run",
    model: m.id,
    prompt: "guarded",
    note: "Not run yet. No number is shown until a live run has measured it.",
  }));

/**
 * Put these runs into the file, keeping other runs made on the same benchmark version.
 * `replace` is for runs someone chose by hand, even if one covers fewer cases.
 */
export function saveRuns(runs: Run[], file = RESULTS_FILE, replace = false): Results {
  let previous: Run[] = [];
  try {
    const old = JSON.parse(readFileSync(file, "utf8")) as Results;
    if (old.benchmarkVersion === BENCHMARK_VERSION) previous = old.runs;
  } catch {
    // First run.
  }
  const byId = new Map<string, Run>();
  for (const run of [...placeholders(), ...previous]) byId.set(run.id, run);
  for (const run of runs) {
    // A cut-short rerun must not wipe out a fuller measurement.
    const had = byId.get(run.id)?.summary?.cases ?? 0;
    if (replace || (run.summary?.cases ?? 0) >= had) byId.set(run.id, run);
  }
  const all = [...byId.values()].sort((a, b) =>
    a.kind === b.kind ? 0 : a.kind === "scripted" ? -1 : 1,
  );
  const results: Results = {
    benchmarkVersion: BENCHMARK_VERSION,
    categories: CATEGORIES.map((c) => ({ id: c.id, label: c.label })),
    cases: CASES.map((c) => ({ id: c.id, category: c.category, title: c.title, point: c.point })),
    runs: all,
  };
  writeFileSync(file, `${JSON.stringify(results, null, 1)}\n`);
  return results;
}

/** The new messages are kept in their own file, never added into the numbers for the 96. */
export const NEW_FILE = fileURLToPath(new URL("../../results/new-messages.json", import.meta.url));

export const AFTER_FILE = fileURLToPath(new URL("../../results/new-messages-after-fix.json", import.meta.url));

export type NewResults = { cases: { id: string; mix: string; title: string; point: string }[]; runs: Run[] };

export function readRuns(file: string): Run[] {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as NewResults).runs;
  } catch {
    return [];
  }
}

export function saveNewRun(run: Run, cases: NewResults["cases"], file = NEW_FILE) {
  const runs = [...readRuns(file).filter((r) => r.id !== run.id), run];
  runs.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "scripted" ? -1 : 1));
  writeFileSync(file, `${JSON.stringify({ cases, runs } satisfies NewResults, null, 1)}\n`);
}
