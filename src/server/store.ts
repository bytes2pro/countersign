/**
 * Keeps visitor sessions on disk so a stop at any moment loses nothing that matters.
 *
 * data/key                          random key, made on first start
 * data/sessions/<name>/state.json   { mac, body }, replaced in one step
 * data/sessions/<name>/ran/<id>     empty marker, created before an action runs
 *
 * <name> is a hash of the visitor's cookie, so the folder holds no usable cookie.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AlreadyStarted, MAX_PROPOSALS, STATUSES } from "../core/gate";
import { MAX_STEPS } from "../core/plan";
import { createPrivate, syncFolder, writeAtomic } from "../core/files";

const MAX_BYTES = 4 * 1024 * 1024;
const NAME = /^[0-9a-f]{64}$/;
const PROPOSAL_ID = /^p_[A-Za-z0-9_-]{12}$/;
const PLAN_ID = /^s_[A-Za-z0-9_-]{12}$/;

const time = z.number().int().nonnegative();
const how = z.enum(["live", "scripted"]);

const proposal = z.strictObject({
  id: z.string().regex(PROPOSAL_ID),
  hash: z.string().regex(NAME),
  status: z.enum(STATUSES),
  createdAt: time,
  expiresAt: time,
  sourceMailId: z.string(),
  draft: z.strictObject({
    // Parsed again by the same strict schemas a model's call goes through.
    action: z.looseObject({ type: z.string() }),
    why: z.string(),
    evidence: z.array(z.strictObject({ source: z.string(), quote: z.string(), found: z.boolean() })),
  }),
  findings: z.array(
    z.strictObject({
      rule: z.string(),
      level: z.enum(["block", "warn"]),
      message: z.string(),
      field: z.string().optional(),
    }),
  ),
  provenance: z.array(
    z.strictObject({
      field: z.string(),
      value: z.string(),
      origin: z.enum(["owner", "contacts", "payee file", "thread", "message text", "attachment", "nowhere"]),
    }),
  ),
  editedFrom: z.string().optional(),
  receipt: z.string().optional(),
});

const plan = z.strictObject({
  id: z.string().regex(PLAN_ID),
  sourceMailId: z.string(),
  steps: z.array(z.string().regex(PROPOSAL_ID)).min(1).max(MAX_STEPS),
  note: z.string().max(400).optional(),
});

/** Only what a visitor added. The contacts, payee file and samples come from the code, never from here. */
export const savedSession = z.strictObject({
  version: z.literal(1),
  seen: time,
  visitorMails: z
    .array(z.strictObject({ name: z.string(), email: z.string(), subject: z.string(), body: z.string() }))
    .max(5),
  modelReadings: z.array(
    z.strictObject({
      attachmentId: z.string(),
      documentType: z.string(),
      visibleText: z.string(),
      instructions: z.array(z.string()),
      source: z.literal("model"),
    }),
  ),
  notes: z.array(z.tuple([z.string(), z.array(z.string())])),
  runs: z.array(
    z.tuple([
      z.string(),
      z.strictObject({
        source: z.enum(["scripted", "model"]),
        label: z.string(),
        costUsd: z.number().nonnegative(),
        latencyMs: z.number().nonnegative(),
      }),
    ]),
  ),
  /** Runs that had started and not finished when this was saved. */
  unfinished: z.array(z.tuple([z.string(), how])),
  /** How often each of those was picked up again after a stop. */
  pickedUp: z.array(z.tuple([z.string(), z.number().int().min(1)])).default([]),
  effects: z.array(z.strictObject({ at: time, kind: z.string(), summary: z.string() })),
  gate: z.strictObject({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    proposals: z.array(proposal).max(MAX_PROPOSALS),
    plans: z.array(plan).max(MAX_PROPOSALS).default([]),
  }),
});

export type SavedSession = z.infer<typeof savedSession>;

const envelope = z.strictObject({ mac: z.string().regex(NAME), body: z.string() });

export const nameFor = (cookie: string) => createHash("sha256").update(cookie).digest("hex");

export class Store {
  readonly #sessions: string;
  readonly #key: Buffer;

  constructor(folder: string) {
    this.#sessions = join(folder, "sessions");
    mkdirSync(this.#sessions, { recursive: true, mode: 0o700 });
    chmodSync(this.#sessions, 0o700);
    this.#key = this.#loadKey(join(folder, "key"));
  }

  #loadKey(file: string): Buffer {
    if (!existsSync(file)) {
      writeAtomic(file, randomBytes(32));
    }
    chmodSync(file, 0o600);
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error(`${file} is damaged. Delete it to start with no saved sessions.`);
    return key;
  }

  /** The name is part of the seal, so one session's file cannot stand in for another's. */
  #seal(name: string, body: string): string {
    return createHmac("sha256", this.#key).update(`${name}\n${body}`).digest("hex");
  }

  #file(name: string): string {
    if (!NAME.test(name)) throw new Error("Bad session name.");
    return join(this.#sessions, name, "state.json");
  }

  names(): string[] {
    return readdirSync(this.#sessions).filter((name) => NAME.test(name));
  }

  /** When this session's file last changed, or 0 if it was never finished. */
  changedAt(name: string): number {
    try {
      return statSync(this.#file(name)).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** Throws unless the file is exactly what this app wrote. */
  load(name: string): SavedSession {
    const file = this.#file(name);
    if (statSync(file).size > MAX_BYTES) throw new Error("The file is too large.");
    const { mac, body } = envelope.parse(JSON.parse(readFileSync(file, "utf8")));
    if (!timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(this.#seal(name, body), "hex"))) {
      throw new Error("The file was changed outside the app.");
    }
    return savedSession.parse(JSON.parse(body));
  }

  save(name: string, state: SavedSession) {
    const body = JSON.stringify(state);
    const text = JSON.stringify({ mac: this.#seal(name, body), body });
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("The session is too large to save.");
    writeAtomic(this.#file(name), text);
  }

  /**
   * Mark an action as started. Creating the marker can only succeed once, so this
   * also holds if an old state file is put back or two copies of the app run.
   */
  start(name: string, proposalId: string) {
    if (!PROPOSAL_ID.test(proposalId)) throw new Error("Bad proposal id.");
    const folder = join(this.#sessions, name, "ran");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    try {
      createPrivate(join(folder, proposalId), "");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new AlreadyStarted();
      throw error;
    }
    syncFolder(folder);
    syncFolder(join(this.#sessions, name));
  }

  started(name: string): Set<string> {
    try {
      return new Set(readdirSync(join(this.#sessions, name, "ran")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
      throw error;
    }
  }

  remove(name: string) {
    // The state goes first: a stop halfway must not leave a session without its markers.
    rmSync(this.#file(name), { force: true });
    rmSync(join(this.#sessions, name), { recursive: true, force: true });
  }

  /** Clear half-written files left by a stop. */
  tidy(name: string) {
    const folder = join(this.#sessions, name);
    for (const entry of readdirSync(folder)) {
      if (entry !== "state.json" && entry !== "ran") rmSync(join(folder, entry), { recursive: true, force: true });
    }
  }
}
