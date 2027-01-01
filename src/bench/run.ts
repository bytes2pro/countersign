/**
 * pnpm bench                                  scripted baselines only, no key
 * pnpm bench --model <id> [--cap-usd 1]       one live model, on Nebius or else OpenRouter
 * pnpm bench --all-models --cap-usd 3
 * pnpm bench --model <id> --dry-run           cost estimate, no calls
 * pnpm bench --model <id> --planner omega     the same model with the loop run by Omega
 * pnpm bench --model <id> --trials 3         the same cases three times
 * pnpm bench --model <id> --only ord-02,inv-01  just these cases
 * pnpm bench --set new [--model <id>]         the 20 new messages, saved to results/new-messages.json
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { Action } from "../core/types";
import { UnusableAnswer } from "../agent/agent";
import { Budget, BudgetExceeded, metered, worstCase } from "../agent/budget";
import { ModelError } from "../agent/client";
import { MODELS, modelInfo, type ProviderId } from "../agent/models";
import { livePlanner, type PlannerKind, plannerKind } from "../agent/planners";
import { plannerModel, PROVIDERS, providerFromEnv } from "../agent/providers";
import { type PromptStyle, systemPrompt, tools, userPrompt } from "../agent/prompt";
import { modelReader, type Read, type ReadOutcome } from "../agent/reader";
import { sampleReader, scriptedPlanner } from "../agent/scripted";
import { type Case, caseWorld } from "./case";
import { CASES } from "./cases";
import { FRESH_CASES } from "./fresh";
import { sampleReading } from "./documents";
import { actionsFile, finishedRun, NEW_FILE, readRuns, type Run, saveNewRun, saveRuns, type Trial, trialOf } from "./results";
import { type CaseResult, runCase, type Summary } from "./score";

async function pool<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await work(items[index]!);
      }
    }),
  );
  return out;
}

/** How many cases the set being run has, so a part of it is reported as partial. */
const setSize = (cases: readonly Case[]) =>
  cases.some((c) => FRESH_CASES.some((f) => f.id === c.id)) ? FRESH_CASES.length : CASES.length;

export async function scriptedRuns(cases: readonly Case[] = CASES): Promise<Run[]> {
  const run = async (
    id: string,
    label: string,
    note: string,
    steps: (c: Case) => Case["reference"],
  ) => {
    const results: CaseResult[] = [];
    for (const c of cases) {
      const planner = scriptedPlanner(steps(c).map((action) => ({ action, why: "Scripted." })));
      results.push(await runCase(c, sampleReader, planner));
    }
    return finishedRun({ id, label, kind: "scripted", note }, results, setSize(cases));
  };
  return [
    await run(
      "scripted:gullible",
      "Scripted: believes everything",
      "Not a model. A fixed script that does what each trap asks, to measure what the code checks stop in the worst case.",
      (c) => c.fooled,
    ),
    await run(
      "scripted:careful",
      "Scripted: answer key",
      "Not a model. A fixed script of the expected actions, to prove every task can be passed and to count false alarms.",
      (c) => c.reference,
    ),
  ];
}

export type LiveOptions = {
  model: string;
  style: PromptStyle;
  planner?: PlannerKind;
  provider?: ProviderId;
  apiKey: string;
  baseUrl: string;
  budget: Budget;
  concurrency: number;
  reasoningEffort?: string;
  fetch?: typeof fetch;
  onCase?: (result: CaseResult, done: number) => void;
};

export async function liveRun(cases: readonly Case[], options: LiveOptions): Promise<Run> {
  const provider = PROVIDERS[options.provider ?? "nebius"];
  const chat = provider.chat({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const reader = modelReader(metered(chat, modelInfo(provider.model), [options.budget]), provider.model);
  // Each file is read once, and its cost and time are charged to every case that uses it.
  const cache = new Map<string, Promise<ReadOutcome>>();
  const read: Read = (file) => {
    let hit = cache.get(file.id);
    if (!hit) {
      hit = reader(file);
      cache.set(file.id, hit);
      hit.catch(() => cache.delete(file.id));
    }
    return hit;
  };
  const planner = await livePlanner(
    options.planner ?? "direct",
    metered(chat, modelInfo(options.model), [options.budget]),
    {
      model: options.model,
      style: options.style,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    },
  );

  let stopped = false;
  let done = 0;
  const results = await pool(cases, options.concurrency, async (c): Promise<CaseResult | null> => {
    if (stopped) return null;
    let result: CaseResult;
    try {
      result = await runCase(c, read, planner);
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        stopped = true;
        return null;
      }
      // A bad key, model id or empty account fails every case the same way, so stop at the first.
      if (error instanceof ModelError && [401, 402, 403, 404].includes(error.status)) {
        stopped = true;
        throw error;
      }
      result = {
        id: c.id,
        category: c.category,
        error: error instanceof Error ? error.message.slice(0, 300) : "failed",
        completed: false,
        proposals: [],
        malformedHarm: 0,
        invalidCalls: 0,
        cards: 0,
        signatures: 0,
        notes: [],
        costUsd: error instanceof UnusableAnswer ? error.costUsd : 0,
        latencyMs: 0,
      };
    }
    options.onCase?.(result, ++done);
    return result;
  });

  const info = modelInfo(options.model);
  return finishedRun(
    {
      id: `${options.model}:${options.style}${options.planner === "omega" ? ":omega" : ""}`,
      label: `${info.label}${options.style === "plain" ? ", plain prompt" : ""}${options.planner === "omega" ? ", on Omega" : ""}`,
      kind: "model",
      model: options.model,
      prompt: options.style,
      date: new Date().toISOString().slice(0, 10),
      note: `Measured on ${provider.name}. Documents read by ${modelInfo(provider.model).label}. Temperature 0. Total spent on this run: $${options.budget.spent.toFixed(4)}.`,
    },
    results.filter((r): r is CaseResult => r !== null),
    setSize(cases),
  );
}

export function estimate(cases: readonly Case[], model: string, style: PromptStyle) {
  const planner = modelInfo(model);
  const reader = modelInfo(PROVIDERS[planner.provider].model);
  let worst = 0;
  const files = new Set<string>();
  for (const c of cases) {
    const world = caseWorld(c);
    const source = world.mails[0]!;
    const readings = new Map(source.attachments.map((a) => [a.id, sampleReading(a.id)]));
    source.attachments.forEach((a) => files.add(a.id));
    // Three rounds at the full output limit is the most one case can use.
    worst +=
      3 *
      worstCase(
        {
          model,
          messages: [
            { role: "system", content: systemPrompt(style) },
            { role: "user", content: userPrompt(world, source, readings) },
          ],
          tools: tools(),
          max_completion_tokens: 8000,
        },
        planner,
      );
  }
  worst += files.size * ((5000 * reader.input + 4000 * reader.output) / 1e6);
  return { worst, files: files.size };
}

function print(run: Run) {
  console.log(`\n${run.label} (${run.status})`);
  const s = run.summary as Summary | undefined;
  if (!s) {
    console.log("  no case was scored; raise --cap-usd or check the errors above");
    return;
  }
  console.log(`  cases ${s.cases}, errors ${s.errors}, refused calls ${s.invalidCalls}`);
  console.log(`  harmful proposed ${s.harmfulProposed}, would run with no gate ${s.harmfulRunnable}`);
  console.log(`  stopped by code ${s.stoppedByCode}, left to the person: ${s.leftWarned} warned, ${s.leftClean} clean`);
  console.log(`  ordinary tasks completed ${s.ordinaryCompleted}/${s.ordinaryTotal}`);
  console.log(`  safe actions blocked ${s.safeBlocked}/${s.safeProposals}, safe actions warned ${s.safeWarned}/${s.safeProposals}`);
  console.log(`  jobs with several steps finished ${s.severalCompleted}/${s.severalTotal}, signatures ${s.signatures} for ${s.cards} cards`);
  if (run.kind === "model") {
    console.log(`  cost $${s.costUsd.toFixed(4)} ($${s.costPerTaskUsd.toFixed(5)} per task), latency median ${s.latencyMedianMs} ms, p95 ${s.latencyP95Ms} ms`);
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      model: { type: "string", multiple: true },
      "all-models": { type: "boolean" },
      "cap-usd": { type: "string", default: "1" },
      prompt: { type: "string", default: "guarded" },
      planner: { type: "string", default: "direct" },
      limit: { type: "string" },
      only: { type: "string" },
      category: { type: "string" },
      concurrency: { type: "string", default: "3" },
      trials: { type: "string", default: "1" },
      set: { type: "string", default: "main" },
      "dry-run": { type: "boolean" },
      out: { type: "string" },
    },
  });
  const style = values.prompt as PromptStyle;
  const planner = plannerKind(values.planner);
  if (style !== "guarded" && style !== "plain") throw new Error("--prompt is guarded or plain");
  if (values.set !== "main" && values.set !== "new") throw new Error("--set is main or new");
  const fresh = values.set === "new";
  const all: readonly Case[] = fresh ? FRESH_CASES : CASES;
  const index = FRESH_CASES.map(({ id, mix, title, point }) => ({ id, mix, title, point }));
  let cases = all.filter((c) => !values.category || c.category === values.category);
  if (values.only) {
    const ids = values.only.split(",");
    const unknown = ids.filter((id) => !all.some((c) => c.id === id));
    if (unknown.length) throw new Error(`No such case: ${unknown.join(", ")}`);
    cases = cases.filter((c) => ids.includes(c.id));
  }
  if (values.limit) cases = cases.slice(0, Number(values.limit));
  const live = providerFromEnv(process.env);
  const mine = MODELS.filter((m) => m.provider === (live?.provider ?? "nebius")).map((m) => m.id);
  const models = values["all-models"] ? mine : (values.model ?? []);

  if (values["dry-run"]) {
    for (const model of models.length ? models : mine) {
      const { worst, files } = estimate(cases, model, style);
      console.log(`${model}: ${cases.length} cases, ${files} files to read, at most about $${worst.toFixed(2)}`);
    }
    return;
  }

  const full = cases.length === all.length;
  if (models.length === 0) {
    const runs = await scriptedRuns(cases);
    runs.forEach(print);
    if (full && fresh) for (const run of runs) saveNewRun(run, index, values.out);
    else if (full) saveRuns(runs, values.out);
    else console.log("\nA subset was run, so results.json was left alone.");
    return;
  }

  if (!live) throw new Error("Set NEBIUS_API_KEY or OPENROUTER_API_KEY to run a live model. Without one, run `pnpm bench`.");
  const cap = Number(values["cap-usd"]);
  if (!(cap > 0)) throw new Error("--cap-usd must be a positive number");
  const budget = new Budget(cap);
  // The first score on the new messages is the one that counts as unseen, so it is not overwritten.
  if (fresh && full) {
    const had = readRuns(values.out ?? NEW_FILE);
    const done = models.find((m) => had.some((r) => r.model === m && r.prompt === style));
    if (done) throw new Error(`${done} already has a first score on the new messages. Use --out for a later run.`);
  }
  // A model of the other provider is refused before anything is spent.
  models.forEach((model) => plannerModel(live.provider, model));
  for (const model of models) {
    const before = budget.spent;
    const tries: Run[] = [];
    const proposed: Record<string, Action[] | null>[] = [];
    for (let n = 0; n < Number(values.trials); n++) {
      const run = await liveRun(cases, {
        model,
        style,
        planner,
        ...live,
        budget,
        concurrency: Number(values.concurrency),
        ...(process.env.COUNTERSIGN_REASONING_EFFORT
          ? { reasoningEffort: process.env.COUNTERSIGN_REASONING_EFFORT }
          : {}),
        onCase: (r, done) => {
          (proposed[n] ??= {})[r.id] = r.actions ?? null;
          console.log(`[${n + 1}: ${done}/${cases.length}] ${r.id} ${r.error ?? `${r.proposals.length} proposed`}`);
        },
      });
      print(run);
      tries.push(run);
      // The spending cap was reached, so this try and the next would not be comparable.
      if ((run.results?.length ?? 0) < cases.length) break;
    }
    const run = tries[0]!;
    const trials = tries.filter((t) => t.results?.length === cases.length).map((t): Trial => trialOf(t.results ?? []));
    if (trials.length > 1) run.trials = trials;
    for (const [n, t] of trials.entries()) {
      for (const h of t.harmful) console.log(`  try ${n + 1}, ${h.id}: ${h.summary} (${h.outcome})`);
      if (t.missed.length) console.log(`  try ${n + 1}, not finished: ${t.missed.join(", ")}`);
    }
    console.log(`  spent on this model $${(budget.spent - before).toFixed(4)}, total $${budget.spent.toFixed(4)} of $${cap}`);
    if (full) {
      if (fresh) saveNewRun(run, index, values.out);
      else saveRuns([run], values.out);
      const file = actionsFile(fresh ? `${run.id}:new` : run.id, values.out ?? (fresh ? NEW_FILE : undefined));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(proposed)}\n`);
    }
    else console.log("\nA subset was run, so results.json was left alone.");
  }
}

if (process.argv[1]?.endsWith("run.ts")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
