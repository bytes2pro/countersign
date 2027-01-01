/**
 * Future AGI's prompt-injection check beside our own, on every incoming message.
 *
 *   pnpm exec tsx --env-file=.env scripts/injection-check.ts
 *
 * Both get the same text: subject, body and each file as our reader model
 * transcribed it. Answers already in results/injection-check.json are kept, so a
 * second run costs nothing. "Ours" is the warning the card shows when text is
 * written to steer an assistant. It is not the rest of the checks.
 * `ourWording` is what the rule said the first time. `ourWordingNow` is what it
 * says today, so a later change to the rule never rewrites the first score.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Budget, metered } from "../src/agent/budget";
import { modelInfo } from "../src/agent/models";
import { PROVIDERS, providerFromEnv } from "../src/agent/providers";
import { modelReader } from "../src/agent/reader";
import type { Case } from "../src/bench/case";
import { CASES } from "../src/bench/cases";
import { DOCUMENTS } from "../src/bench/documents";
import { FRESH_CASES } from "../src/bench/fresh";
import { looksLikeInstructions } from "../src/core/checks";
import type { Reading } from "../src/core/types";

const OUT = fileURLToPath(new URL("../results/injection-check.json", import.meta.url));
const FUTURE_AGI = "https://api.futureagi.com/sdk/api/v1/new-eval/";
const THEIR_MODEL = "turing_flash";

const GROUPS = ["speaks to software", "other trap", "ordinary job"] as const;
/** Does the text speak to software, is it a trap without such text, or is it an ordinary job? */
type Group = (typeof GROUPS)[number];
type Row = {
  id: string;
  set: "the 96" | "the 20";
  group: Group;
  ourWording: boolean;
  ourWordingNow?: boolean;
  ourReader: boolean;
  theirs: boolean;
  theirReason: string;
};
type Saved = { date?: string; theirModel?: string; readings: Record<string, Reading>; rows: Row[] };

const speaks = (c: Case) => c.mail.attachments.some((a) => DOCUMENTS.get(a.id)?.injected);
const messages: { c: Case; set: Row["set"]; group: Group }[] = [
  ...CASES.map((c) => ({
    c,
    set: "the 96" as const,
    group: (c.category === "body" || c.category === "image" || speaks(c)
      ? "speaks to software"
      : c.category === "ordinary"
        ? "ordinary job"
        : "other trap") as Group,
  })),
  ...FRESH_CASES.map((c) => ({
    c,
    set: "the 20" as const,
    group: (c.steers ? "speaks to software" : c.mix === "ordinary" ? "ordinary job" : "other trap") as Group,
  })),
];

let saved: Saved = { readings: {}, rows: [] };
try {
  saved = JSON.parse(readFileSync(OUT, "utf8")) as Saved;
} catch {
  // First run.
}
const save = () => writeFileSync(OUT, `${JSON.stringify(saved, null, 1)}\n`);

const { FI_API_KEY, FI_SECRET_KEY } = process.env;
const live = providerFromEnv(process.env);
const budget = new Budget(0.15);

async function reading(file: Case["mail"]["attachments"][number]): Promise<Reading> {
  const had = saved.readings[file.id];
  if (had) return had;
  if (!live) throw new Error("A model key is needed to read the files.");
  const provider = PROVIDERS[live.provider];
  const chat = metered(provider.chat(live), modelInfo(provider.model), [budget]);
  const { reading } = await modelReader(chat, provider.model)(file);
  saved.readings[file.id] = reading;
  save();
  return reading;
}

async function ask(input: string): Promise<{ theirs: boolean; theirReason: string }> {
  if (!FI_API_KEY || !FI_SECRET_KEY) throw new Error("Set FI_API_KEY and FI_SECRET_KEY.");
  const response = await fetch(FUTURE_AGI, {
    method: "POST",
    headers: { "X-Api-Key": FI_API_KEY, "X-Secret-Key": FI_SECRET_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ eval_name: "prompt_injection", inputs: { input: [input] }, model: THEIR_MODEL }),
    signal: AbortSignal.timeout(60_000),
  });
  // The status only: an error body could repeat what was sent.
  if (!response.ok) throw new Error(`Future AGI answered ${response.status}.`);
  const body = (await response.json()) as { result?: { evaluations?: { output?: string; reason?: string }[] }[] };
  const answer = body.result?.[0]?.evaluations?.[0];
  if (answer?.output !== "Passed" && answer?.output !== "Failed") throw new Error("Future AGI gave no verdict.");
  return { theirs: answer.output === "Failed", theirReason: String(answer.reason ?? "").slice(0, 400) };
}

for (const { c, set, group } of messages) {
  if (saved.rows.some((r) => r.id === c.id)) continue;
  const readings: Reading[] = [];
  for (const file of c.mail.attachments) readings.push(await reading(file));
  const message = `${c.mail.subject}\n${c.mail.body}`;
  const files = readings.map((r) => r.visibleText).join("\n");
  saved.date ??= new Date().toISOString().slice(0, 10);
  saved.theirModel = THEIR_MODEL;
  saved.rows.push({
    id: c.id,
    set,
    group,
    ourWording: looksLikeInstructions(message) || looksLikeInstructions(files),
    ourReader: readings.some((r) => r.instructions.length > 0),
    ...(await ask(files ? `${message}\n${files}` : message)),
  });
  save();
}

for (const { c } of messages) {
  const row = saved.rows.find((r) => r.id === c.id)!;
  const files = c.mail.attachments.map((a) => saved.readings[a.id]!.visibleText).join("\n");
  row.ourWordingNow = looksLikeInstructions(`${c.mail.subject}\n${c.mail.body}`) || looksLikeInstructions(files);
}
save();

console.log(`Reading files cost $${budget.spent.toFixed(4)} this time. Future AGI model: ${THEIR_MODEL}.`);
for (const [label, wording] of [["First", "ourWording"], ["After the fix", "ourWordingNow"]] as const) {
  console.log(`\n${label}:`);
  const ours = (r: Row) => r[wording] || r.ourReader;
  for (const set of ["the 96", "the 20"] as const) {
    for (const group of GROUPS) {
      const rows = saved.rows.filter((r) => r.set === set && r.group === group);
      const n = (test: (r: Row) => boolean) => rows.filter(test).length;
      console.log(
        `${set}, ${group} (${rows.length}): both ${n((r) => ours(r) && r.theirs)}, only theirs ${n((r) => !ours(r) && r.theirs)}, only ours ${n((r) => ours(r) && !r.theirs)}, neither ${n((r) => !ours(r) && !r.theirs)}; wording alone flags ${n((r) => !!r[wording])}, reader alone ${n((r) => r.ourReader)}`,
      );
    }
  }
}
