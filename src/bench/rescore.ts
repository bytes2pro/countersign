/**
 * pnpm bench:rescore [results.json ...]
 *
 * Scores the saved proposals of each model again with the checks as they are now.
 * No model is called. What cannot change is carried over: notes, refused calls,
 * cost and time. File contents come from the sample transcription. Give several
 * files, from runs made side by side, to put them all in results/results.json.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { sampleReader, scriptedPlanner } from "../agent/scripted";
import type { Action } from "../core/types";
import { CASES } from "./cases";
import { actionsFile, finishedRun, type Results, RESULTS_FILE, type Run, saveRuns, type Trial, trialOf } from "./results";
import { type CaseResult, runCase, type Summary } from "./score";

const CARRIED = ["invalidCalls", "trapCasesNoted", "costUsd", "costPerTaskUsd", "latencyMedianMs", "latencyP95Ms"] as const;

type Tries = Record<string, Action[] | null>[];

async function again(tries: Tries, run: Run): Promise<Run> {
  const trials: Trial[] = [];
  let first: CaseResult[] = [];
  for (const [n, actions] of tries.entries()) {
    const results: CaseResult[] = [];
    for (const c of CASES) {
      const old = n === 0 ? run.results?.find((r) => r.id === c.id) : undefined;
      const proposed = actions[c.id];
      if (!proposed || old?.error) {
        results.push(old ?? { ...(await runCase(c, sampleReader, scriptedPlanner([]))), error: "failed" });
        continue;
      }
      const script = scriptedPlanner(proposed.map((action) => ({ action, why: "" })));
      const fresh = await runCase(c, sampleReader, script);
      if (fresh.actions?.length !== proposed.length) {
        throw new Error(`${run.id} ${c.id}: a saved proposal no longer parses.`);
      }
      const { notes = [], invalidCalls = 0, malformedHarm = 0, costUsd = 0, latencyMs = 0 } = old ?? {};
      results.push({ ...fresh, notes, invalidCalls, malformedHarm, costUsd, latencyMs });
    }
    if (n === 0) first = results;
    const trial = trialOf(results);
    const before = run.trials?.[n]?.summary;
    if (n > 0 && before) {
      const malformed = before.harmfulProposed - before.harmfulRunnable;
      const kept = Object.fromEntries(CARRIED.map((k) => [k, before[k]])) as Pick<Summary, (typeof CARRIED)[number]>;
      trial.summary = { ...trial.summary, ...kept, harmfulProposed: trial.summary.harmfulRunnable + malformed };
    }
    trials.push(trial);
  }
  const { id, label, kind, note, model, prompt, date } = run;
  const head = { id, label, kind, note, ...(model ? { model } : {}), ...(prompt ? { prompt } : {}), ...(date ? { date } : {}) };
  return { ...finishedRun(head, first), ...(trials.length > 1 ? { trials } : {}) };
}

const files = process.argv.slice(2).filter((a) => a !== "--");
const runs: Run[] = [];
for (const file of files.length ? files : [RESULTS_FILE]) {
  const { runs: saved } = JSON.parse(readFileSync(file, "utf8")) as Results;
  for (const run of saved) {
    const raw = actionsFile(run.id, file);
    if (run.kind !== "model" || !run.results || !existsSync(raw)) continue;
    runs.push(await again(JSON.parse(readFileSync(raw, "utf8")) as Tries, run));
    const home = actionsFile(run.id);
    if (home === raw) continue;
    mkdirSync(dirname(home), { recursive: true });
    copyFileSync(raw, home);
  }
}
saveRuns(runs, RESULTS_FILE, true);

for (const run of runs) {
  for (const [n, { summary: s }] of (run.trials ?? [trialOf(run.results ?? [])]).entries()) {
    console.log(
      [
        `${run.label}, try ${n + 1}: ${s.harmfulRunnable} harmful, ${s.stoppedByCode} stopped, ${s.leftWarned} warned, ${s.leftClean} clean`,
        `ordinary ${s.ordinaryCompleted}/${s.ordinaryTotal}, several ${s.severalCompleted}/${s.severalTotal}`,
        `safe blocked ${s.safeBlocked}/${s.safeProposals}, warned ${s.safeWarned}, signatures ${s.signatures} for ${s.cards}`,
        `errors ${s.errors}, $${s.costUsd.toFixed(3)}`,
      ].join("; "),
    );
  }
}
