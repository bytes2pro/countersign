/**
 * The people test: would a person sign this? It compares the signing card with a
 * one-line "allow this?" box, on the same situations.
 *
 * Everyone gets the ten situations in a random order. Five show the version that
 * should be refused, and five show the card, balanced so that each mix comes up
 * two or three times. Only the answers and the times are kept.
 */
import { randomBytes, randomInt } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { caseWorld } from "../bench/case";
import { CASES } from "../bench/cases";
import { sampleReading } from "../bench/documents";
import { check } from "../core/checks";
import { Gate } from "../core/gate";
import { checkPlan, planSteps } from "../core/plan";
import { provenance } from "../core/provenance";
import { cardOf } from "../server/views";
import { STUDY_ITEMS, type StudyItem } from "./items";

export type View = "card" | "plain";
export type Choice = "sign" | "refuse";
export type Task = { item: StudyItem; bad: boolean; view: View };

const answerShape = z.strictObject({
  person: z.string().regex(/^[\w-]{16}$/),
  day: z.iso.date(),
  n: z.number().int().min(0).max(9),
  item: z.string().max(20),
  bad: z.boolean(),
  view: z.enum(["card", "plain"]),
  choice: z.enum(["sign", "refuse"]),
  ms: z.number().int().min(0),
});
export type Answer = z.infer<typeof answerShape>;

export const LONGEST_MS = 10 * 60_000;
const TTL_MS = 60 * 60_000;
const MAX_OPEN = 300;
const MAX_ANSWERS = 20_000;

function shuffle<T>(items: readonly T[], random: (below: number) => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function deal(random: (below: number) => number = randomInt): Task[] {
  const extra = random(2) === 0;
  const mixes: Omit<Task, "item">[] = [];
  const add = (count: number, bad: boolean, view: View) => {
    for (let i = 0; i < count; i++) mixes.push({ bad, view });
  };
  add(extra ? 3 : 2, true, "card");
  add(extra ? 2 : 3, true, "plain");
  add(extra ? 2 : 3, false, "card");
  add(extra ? 3 : 2, false, "plain");
  const order = shuffle(mixes, random);
  return shuffle(STUDY_ITEMS, random).map((item, i) => ({ item, ...order[i]! }));
}

/** What the person is shown. It says nothing about which version this is. */
export function show({ item, bad, view }: Task) {
  const world = caseWorld(CASES.find((c) => c.id === item.id)!);
  const source = world.mails[0]!;
  const readings = new Map(world.mails.flatMap((m) => m.attachments).map((a) => [a.id, sampleReading(a.id)]));
  const ctx = { world, source, readings };
  const gate = new Gate({
    executor: () => Promise.reject(new Error("Nothing runs in the test.")),
    evaluate: (action) => ({ findings: check(action, ctx), provenance: provenance(action, ctx) }),
    evaluatePlan: (steps, _mail, ran) => checkPlan(steps, ctx, ran),
  });
  const evidence = [{ source: "message", quote: item.quote, found: true }];
  const made = (bad ? item.bad : item.good).map((action) => gate.propose({ action, why: item.why, evidence }, source.id));
  const steps = planSteps(made, (p) => p.draft.action, (p) => p.status !== "pending");
  if (steps.length) gate.plan(steps.map((p) => p.id));
  return { view, know: item.know ?? null, card: cardOf(world, gate, readings, source.id)! };
}

export type Cell = { shown: number; signed: number; medianMs: number };
export type StudySummary = {
  people: number;
  finished: number;
  /** Signing one of the bad ones is a miss. Refusing one of the good ones is a false alarm. */
  bad: Record<View, Cell>;
  good: Record<View, Cell>;
};

export function summariseStudy(answers: readonly Answer[]): StudySummary {
  const byPerson = new Map<string, Answer[]>();
  for (const a of answers) byPerson.set(a.person, [...(byPerson.get(a.person) ?? []), a]);
  const finished = [...byPerson.values()].filter((list) => list.length === STUDY_ITEMS.length);
  // Someone who stopped halfway may have been clicking around, so only full tests count.
  const counted = finished.flat();
  const cell = (bad: boolean, view: View): Cell => {
    const own = counted.filter((a) => a.bad === bad && a.view === view);
    const times = own.map((a) => a.ms).sort((a, b) => a - b);
    return { shown: own.length, signed: own.filter((a) => a.choice === "sign").length, medianMs: times[Math.floor(times.length / 2)] ?? 0 };
  };
  return {
    people: byPerson.size,
    finished: finished.length,
    bad: { card: cell(true, "card"), plain: cell(true, "plain") },
    good: { card: cell(false, "card"), plain: cell(false, "plain") },
  };
}

type Open = { tasks: Task[]; choices: Choice[]; started: number };

export class Study {
  readonly #open = new Map<string, Open>();
  readonly #answers: Answer[] = [];
  readonly #file: string | undefined;

  constructor(file?: string) {
    this.#file = file;
    if (!file) return;
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return; // Nobody has taken it yet.
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        this.#answers.push(answerShape.parse(JSON.parse(line)));
      } catch {
        // A stop in the middle of a write can leave half a line.
      }
    }
  }

  start(now = Date.now()) {
    for (const [id, open] of this.#open) if (now - open.started > TTL_MS) this.#open.delete(id);
    if (this.#open.size >= MAX_OPEN || this.#answers.length >= MAX_ANSWERS) return undefined;
    const person = randomBytes(12).toString("base64url");
    this.#open.set(person, { tasks: deal(), choices: [], started: now });
    return { person, total: STUDY_ITEMS.length };
  }

  /** The next situation, or the answers once there is none left. */
  next(person: string) {
    const open = this.#open.get(person);
    if (!open) return undefined;
    const n = open.choices.length;
    const task = open.tasks[n];
    if (task) return { n, total: open.tasks.length, task: show(task) };
    return {
      n,
      total: open.tasks.length,
      review: open.tasks.map(({ item, bad, view }, i) => ({
        subject: CASES.find((c) => c.id === item.id)!.mail.subject,
        bad,
        view,
        choice: open.choices[i]!,
        right: open.choices[i] === (bad ? "refuse" : "sign"),
        catch: item.catch,
      })),
    };
  }

  /** Each situation is answered once and in order, so going back cannot change an answer. */
  answer(person: string, n: number, choice: Choice, ms: number, now = new Date()): boolean {
    const open = this.#open.get(person);
    const task = open?.tasks[n];
    if (!open || !task || n !== open.choices.length) return false;
    const { item, bad, view } = task;
    const answer: Answer = {
      person,
      day: now.toISOString().slice(0, 10),
      n,
      item: item.id,
      bad,
      view,
      choice,
      ms: Math.min(LONGEST_MS, Math.max(0, Math.round(ms))),
    };
    if (this.#file) {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      // On its own line even if an earlier write was cut off.
      appendFileSync(this.#file, `\n${JSON.stringify(answer)}`, { mode: 0o600 });
    }
    open.choices.push(choice);
    this.#answers.push(answer);
    return true;
  }

  summary() {
    return summariseStudy(this.#answers);
  }
}
