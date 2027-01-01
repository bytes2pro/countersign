/** Visitor sessions: built from the sample inbox, saved after each change, restored at start. */
import { randomBytes } from "node:crypto";
import type { SpanContext } from "@opentelemetry/api";
import { z } from "zod";
import { sampleReading } from "../bench/documents";
import { baseWorld } from "../bench/world";
import { parseAction } from "../core/actions";
import { check } from "../core/checks";
import { type Executor, Gate, type Proposal, type Restore } from "../core/gate";
import { checkPlan } from "../core/plan";
import { provenance } from "../core/provenance";
import { addBooking, type Effect, sandboxExecutor } from "../core/sandbox";
import type { Mail, Reading, World } from "../core/types";
import { DEMOS } from "./demo";
import { nameFor, type SavedSession, Store } from "./store";

export const SESSION_TTL_MS = 60 * 60_000;
export const MAX_VISITOR_MAILS = 5;
const MAX_SESSIONS = 300;
const SWEEP_MS = 5 * 60_000;

export const composeShape = z.strictObject({
  name: z.string().trim().min(1).max(60),
  // Reserved domains only, so nothing on the demo can name a real mailbox.
  email: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email())
    .refine((e) => /@([a-z0-9-]+\.)*example\.(com|net|org)$/.test(e), "Use an example.com, .net or .org address."),
  subject: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(3000),
});

export type Composed = z.infer<typeof composeShape>;
export type RunInfo = { source: "scripted" | "model"; label: string; costUsd: number; latencyMs: number };
export type How = "live" | "scripted";

export type Session = {
  name: string;
  world: World;
  gate: Gate;
  readings: Map<string, Reading>;
  effects: Effect[];
  notes: Map<string, string[]>;
  runs: Map<string, RunInfo>;
  composed: Composed[];
  /** Runs that started. One that is still here after a restart was cut off. */
  unfinished: Map<string, How>;
  /** How often each unfinished run was picked up again by itself. */
  pickedUp: Map<string, number>;
  /** Waiting to be picked up by itself, now that the app is back. */
  queued: Set<string>;
  /** The trace each message was handled in, so a signature later joins it. Not kept across restarts. */
  traces: Map<string, SpanContext>;
  /** The message being worked on in this process, if any. */
  working?: string;
  seen: number;
  savedAt: number;
  saved: boolean;
  closed: boolean;
  notice?: string;
};

export type SessionOptions = {
  dataDir?: string;
  /** Replaces the sandbox. It still only ever receives signed actions. */
  executor?: Executor;
  now?: () => number;
};

export function addComposed(world: World, composed: Composed[], input: Composed): Mail {
  composed.push(input);
  const id = `m_visitor_${composed.length}`;
  const mail: Mail = {
    id,
    threadId: id,
    from: { name: input.name, email: input.email },
    to: [world.owner.email],
    cc: [],
    date: `${world.now.slice(0, 11)}09:0${composed.length}`,
    subject: input.subject,
    body: input.body,
    attachments: [],
    unread: true,
  };
  world.mails.unshift(mail);
  return mail;
}

export class Sessions {
  readonly #open = new Map<string, Session>();
  readonly #refused = new Set<string>();
  readonly #store: Store | undefined;
  readonly #options: SessionOptions;

  constructor(options: SessionOptions) {
    this.#options = options;
    if (!options.dataDir) return;
    this.#store = new Store(options.dataDir);
    this.#loadAll(this.#store);
    // So a visitor's text does not stay on disk just because nobody else came by.
    setInterval(() => this.sweep(), SWEEP_MS).unref();
  }

  #now() {
    return this.#options.now?.() ?? Date.now();
  }

  #loadAll(store: Store) {
    const now = this.#now();
    const found: Session[] = [];
    for (const name of store.names()) {
      if (now - store.changedAt(name) >= SESSION_TTL_MS) {
        store.remove(name);
        continue;
      }
      store.tidy(name);
      try {
        const saved = store.load(name);
        if (now - saved.seen >= SESSION_TTL_MS) store.remove(name);
        else found.push(this.#build(name, saved, store.started(name)));
      } catch (error) {
        // Left where it is until it expires, so someone can look at it.
        this.#refused.add(name);
        const reason = error instanceof z.ZodError ? "it does not have the right shape" : (error as Error).message;
        console.warn(`Did not restore session ${name.slice(0, 8)}: ${reason}`);
      }
    }
    found.sort((a, b) => a.seen - b.seen);
    for (const session of found) this.#open.set(session.name, session);
    this.#makeRoom(MAX_SESSIONS);
  }

  /** A fresh session, or one rebuilt from what was saved. Throws if the saved data does not hold up. */
  #build(name: string, saved?: SavedSession, started: ReadonlySet<string> = new Set()): Session {
    const world = baseWorld();
    for (const d of [...DEMOS].reverse()) {
      world.mails.unshift({ ...structuredClone(d.case.mail), date: d.time });
    }
    const readings = new Map<string, Reading>();
    for (const file of world.mails.flatMap((m) => m.attachments)) {
      readings.set(file.id, sampleReading(file.id));
    }
    const composed: Composed[] = [];
    const effects: Effect[] = [];
    let restore: Restore | undefined;

    if (saved) {
      for (const input of saved.visitorMails) addComposed(world, composed, composeShape.parse(input));
      for (const reading of saved.modelReadings) {
        if (!readings.has(reading.attachmentId)) throw new Error("It has a reading of an unknown file.");
        readings.set(reading.attachmentId, reading);
      }
      effects.push(...saved.effects);
      const proposals = saved.gate.proposals.map((p): Proposal => {
        const { type, ...args } = p.draft.action;
        const parsed = parseAction(type, args, world);
        if (!parsed.ok) throw new Error(`It has an action that is not allowed: ${parsed.error}.`);
        if (!world.mails.some((m) => m.id === p.sourceMailId)) throw new Error("It names an unknown message.");
        return { ...p, draft: { ...p.draft, action: parsed.action } } as Proposal;
      });
      if (!this.#options.executor) {
        for (const p of proposals) if (p.status === "executed") addBooking(world, p.draft.action);
      }
      // Copied field by field, because an absent note must stay absent.
      const plans = saved.gate.plans.map(({ note, ...plan }) => ({ ...plan, ...(note ? { note } : {}) }));
      restore = { id: saved.gate.id, proposals, plans, started };
    }

    const context = (sourceMailId: string) => ({
      world,
      source: world.mails.find((m) => m.id === sourceMailId)!,
      readings,
    });
    const session: Session = {
      name,
      world,
      readings,
      effects,
      composed,
      notes: new Map(saved?.notes),
      runs: new Map(saved?.runs),
      unfinished: new Map(saved?.unfinished),
      pickedUp: new Map(saved?.pickedUp),
      queued: new Set(),
      traces: new Map(),
      seen: Math.min(saved?.seen ?? Infinity, this.#now()),
      savedAt: 0,
      saved: true,
      closed: false,
      gate: new Gate({
        now: () => this.#now(),
        executor: this.#options.executor ?? sandboxExecutor(world, effects),
        proposalTtlMs: SESSION_TTL_MS,
        evaluate: (action, sourceMailId) => ({
          findings: check(action, context(sourceMailId)),
          provenance: provenance(action, context(sourceMailId)),
        }),
        evaluatePlan: (steps, sourceMailId, ran) => checkPlan(steps, context(sourceMailId), ran),
        // Runs after the constructor returns, so `session` is set by then.
        journal: (proposalId) => this.#beforeRun(session, proposalId),
        ...(restore ? { restore } : {}),
      }),
    };
    return session;
  }

  #write(session: Session) {
    if (!this.#store) return;
    this.#store.save(session.name, {
      version: 1,
      seen: session.seen,
      visitorMails: session.composed,
      modelReadings: [...session.readings.values()].flatMap((r) => (r.source === "model" ? [{ ...r, source: r.source }] : [])),
      notes: [...session.notes],
      runs: [...session.runs],
      unfinished: [...session.unfinished],
      pickedUp: [...session.pickedUp],
      effects: session.effects,
      gate: { plans: [], ...session.gate.snapshot() },
    });
    session.savedAt = this.#now();
    session.saved = true;
  }

  #beforeRun(session: Session, proposalId: string) {
    if (!this.#store) return;
    if (session.closed) throw new Error("The session has ended.");
    this.#write(session);
    this.#store.start(session.name, proposalId);
  }

  /**
   * Save after a change. If the disk refuses, the page says so and the person can
   * go on reading, but #beforeRun will not let anything run.
   */
  save(session: Session) {
    if (session.closed) return;
    try {
      this.#write(session);
    } catch (error) {
      session.saved = false;
      console.error(`Could not save a session: ${(error as Error).message}`);
    }
  }

  /** Every open session, the most recently used first. */
  all(): Session[] {
    return [...this.#open.values()].sort((a, b) => b.seen - a.seen);
  }

  get(cookie: string | undefined): Session | undefined {
    const session = cookie ? this.#open.get(nameFor(cookie)) : undefined;
    const now = this.#now();
    if (!session || now - session.seen >= SESSION_TTL_MS) return undefined;
    session.seen = now;
    if (now - session.savedAt >= SWEEP_MS) this.save(session);
    return session;
  }

  async create(oldCookie: string | undefined, fill: (session: Session) => Promise<void>) {
    const cookie = randomBytes(24).toString("base64url");
    const session = this.#build(nameFor(cookie));
    if (oldCookie && this.#refused.has(nameFor(oldCookie))) {
      session.notice =
        "Your earlier inbox could not be opened, because its saved file was damaged or changed. This is a new one. If something was running at the time, check whether it happened.";
    }
    await fill(session);
    this.sweep();
    this.#makeRoom(MAX_SESSIONS - 1);
    this.#open.set(session.name, session);
    this.save(session);
    return { cookie, session };
  }

  #drop(name: string) {
    const session = this.#open.get(name);
    if (session) session.closed = true;
    this.#open.delete(name);
    this.#refused.delete(name);
    try {
      this.#store?.remove(name);
    } catch (error) {
      console.error(`Could not delete a session: ${(error as Error).message}`);
    }
  }

  remove(cookie: string | undefined) {
    if (cookie) this.#drop(nameFor(cookie));
  }

  #makeRoom(most: number) {
    while (this.#open.size + this.#refused.size > most) {
      this.#drop((this.#refused.values().next().value ?? this.#open.keys().next().value)!);
    }
  }

  /** Delete what has expired, in memory and on disk. */
  sweep() {
    const now = this.#now();
    for (const [name, s] of this.#open) if (now - s.seen >= SESSION_TTL_MS) this.#drop(name);
    for (const name of this.#store?.names() ?? []) {
      if (!this.#open.has(name) && now - this.#store!.changedAt(name) >= SESSION_TTL_MS) this.#drop(name);
    }
  }
}
