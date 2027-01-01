import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tracer } from "@opentelemetry/api";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import type { Outbox, Planner } from "../agent/agent";
import { Budget, BudgetExceeded, metered, VisitorLimits, type VisitorPolicy } from "../agent/budget";
import { handleMessage } from "../agent/handle";
import type { Chat } from "../agent/client";
import { modelInfo, type ProviderId } from "../agent/models";
import { livePlanner, type PlannerKind } from "../agent/planners";
import { PROVIDERS } from "../agent/providers";
import { modelReader, type Read } from "../agent/reader";
import { DOCS_DIR, pageImages } from "../agent/render";
import { sampleReader, scriptedPlanner } from "../agent/scripted";
import { RESULTS_FILE } from "../bench/results";
import { DOCUMENTS } from "../bench/documents";
import { parseAction } from "../core/actions";
import { composioExecutor } from "../core/composio";
import { type Executor, GateError, type PlanView, type Proposal } from "../core/gate";
import { planSteps } from "../core/plan";
import type { Mail, Reading } from "../core/types";
import { type Fields, Step, step, tracedChat } from "../trace";
import { DEMOS } from "./demo";
import { obey } from "./heuristic";
import { Study } from "../study/study";
import { cardOf } from "./views";
import { addComposed, composeShape, type How, MAX_VISITOR_MAILS, type Session, Sessions } from "./sessions";

export type Config = {
  /** Present only when a provider key is set. Without it the app is scripted. Nebius unless said. */
  live?: { provider?: ProviderId; apiKey: string; baseUrl: string; model: string; planner?: PlannerKind };
  policy: VisitorPolicy & { runCapUsd: number };
  ledgerFile?: string;
  /** Where sessions are kept. Without it everything is in memory. */
  dataDir?: string;
  /** Used by the tests to see what really ran. */
  executor?: Executor;
  trustProxy?: boolean;
  cookieSecure?: boolean;
  composio?: { apiKey: string; userId: string };
  /** Present only when tracing is on. */
  tracer?: Tracer;
  fetch?: typeof fetch;
};

const signShape = z.strictObject({ hash: z.string().length(64), acknowledged: z.array(z.string()).max(100) });

const answerInput = z.strictObject({
  n: z.number().int().min(0).max(20),
  choice: z.enum(["sign", "refuse"]),
  ms: z.number().min(0),
});

/** How often a run that was cut off is picked up by itself. After that a person has to press the button. */
const MAX_PICKUPS = 2;
/** The most runs picked up after one start, so a busy demo does not spend its day at once. */
const MAX_QUEUE = 20;

export const createApp = (config: Config) => createServer(config).app;

export function createServer(config: Config) {
  const executor = config.executor ?? (config.composio ? composioExecutor(config.composio) : undefined);
  const sessions = new Sessions({
    ...(config.dataDir ? { dataDir: config.dataDir } : {}),
    ...(executor ? { executor } : {}),
  });
  const readingCache = new Map<string, Reading>();
  const limits = new VisitorLimits(config.policy, config.ledgerFile ? { file: config.ledgerFile } : {});
  const provider = PROVIDERS[config.live?.provider ?? "nebius"];
  const chat: Chat | undefined = config.live
    ? provider.chat({
        apiKey: config.live.apiKey,
        baseUrl: config.live.baseUrl,
        ...(config.fetch ? { fetch: config.fetch } : {}),
      })
    : undefined;
  const liveLabel = config.live
    ? `${modelInfo(config.live.model).label}${config.live.planner === "omega" ? " on Omega" : ""}`
    : "";

  const quiet = new Step(undefined);

  async function run(session: Session, mail: Mail, how: How, at: Step = quiet) {
    let read: Read = sampleReader;
    let planner: Planner;
    if (how === "live") {
      const budget = new Budget(config.policy.runCapUsd);
      const budgets = [budget, limits.dayBudget];
      const reader = modelReader(metered(chat!, modelInfo(provider.model), budgets), provider.model);
      read = async (file) => {
        const own = session.readings.get(file.id);
        const cached = readingCache.get(file.id) ?? (own?.source === "model" ? own : undefined);
        if (cached) return { reading: cached, costUsd: 0, latencyMs: 0 };
        const outcome = await reader(file);
        readingCache.set(file.id, outcome.reading);
        // Kept straight away, so a run that is cut off does not pay for this file again.
        session.readings.set(file.id, outcome.reading);
        sessions.save(session);
        return outcome;
      };
      const { model, planner: kind = "direct" } = config.live!;
      const spending = metered(chat!, modelInfo(model), budgets);
      planner = async (turn, outbox) =>
        at.child("Plan", "CHAIN", async (s) => {
          s.facts({ planner: kind });
          return (await livePlanner(kind, tracedChat(spending, s), { model }))(turn, outbox);
        });
    } else {
      const known = DEMOS.find((d) => d.case.mail.id === mail.id);
      const script = scriptedPlanner(known ? known.steps : obey(session.world, mail));
      planner = async (turn, outbox) =>
        at.child("Plan", "CHAIN", (s) => {
          s.facts({ planner: "scripted" });
          return script(turn, outbox);
        });
    }

    const tracedRead: Read = (file) =>
      at.child("Read attachment", "TOOL", async (s) => {
        const outcome = await read(file);
        s.facts({ "tool.name": "read_attachment", "gen_ai.cost.total": outcome.costUsd });
        s.content({ input: file.name, output: outcome.reading.visibleText });
        return outcome;
      });

    const notes: string[] = [];
    const drafts: Parameters<Outbox["propose"]>[0][] = [];
    const handled = await handleMessage({ world: session.world, source: mail }, tracedRead, planner, () => ({
      propose: (draft) => void drafts.push(draft),
      note: (text) => notes.push(text),
      invalid: (name, error) => notes.push(`A call to "${name}" was refused: ${error}.`),
    }));

    // Replace what was waiting only once the new run has finished.
    for (const old of session.gate.list()) {
      if (old.sourceMailId === mail.id) session.gate.withdraw(old.id);
    }
    for (const [id, reading] of handled.readings) session.readings.set(id, reading);
    const made: Proposal[] = [];
    for (const draft of drafts.slice(0, 6)) {
      await at.child("Check", "GUARDRAIL", (s) => {
        const p = session.gate.propose(draft, mail.id);
        made.push(p);
        s.facts(factsOf(p));
        s.content({ input: p.draft.action, output: p.findings });
      });
    }
    const steps = planSteps(made, (p) => p.draft.action, (p) => p.status !== "pending");
    if (steps.length) session.gate.plan(steps.map((p) => p.id));
    at.facts({ answered_by: how === "live" ? liveLabel : "scripted", "gen_ai.cost.total": handled.costUsd });
    at.content({ input: { subject: mail.subject, body: mail.body }, output: drafts.map((d) => d.action) });
    session.notes.set(mail.id, notes);
    session.runs.set(mail.id, {
      source: how === "live" ? "model" : "scripted",
      label: how === "live" ? liveLabel : "Scripted sample",
      costUsd: handled.costUsd,
      latencyMs: handled.latencyMs,
    });
  }

  async function session(c: Context): Promise<Session> {
    const old = getCookie(c, "cs");
    const hit = sessions.get(old);
    if (hit) return hit;
    const { cookie, session: fresh } = await sessions.create(old, async (s) => {
      for (const d of DEMOS) await run(s, s.world.mails.find((m) => m.id === d.case.mail.id)!, "scripted");
    });
    setCookie(c, "cs", cookie, {
      httpOnly: true,
      sameSite: "Strict",
      secure: config.cookieSecure ?? false,
      path: "/",
    });
    return fresh;
  }

  /** About a proposal, without its words. */
  const factsOf = (p: Proposal): Fields => ({
    "proposal.id": p.id,
    "proposal.action": p.draft.action.type,
    "proposal.status": p.status,
    "proposal.blocked_by": p.findings.filter((f) => f.level === "block").map((f) => f.rule).join(", "),
    "proposal.warned_by": p.findings.filter((f) => f.level === "warn").map((f) => f.rule).join(", "),
  });

  /**
   * Whether words may be recorded. A visitor's message is also listed in the
   * prompt for every other message, and a booking they edited is in the calendar,
   * so one of either closes the whole inbox.
   */
  const sampleOnly = (s: Session) => () => s.composed.length === 0 && !s.gate.list().some((p) => p.editedFrom);

  /** A step a person took on a proposal, in the trace of the message it came from. */
  const personStep = <T>(s: Session, id: string, name: string, work: (at: Step) => Promise<T> | T) => {
    const parent = s.traces.get(s.gate.get(id).sourceMailId);
    return step(config.tracer, name, "TOOL", { ...(parent ? { parent } : {}), open: sampleOnly(s), session: s.name.slice(0, 16) }, work);
  };

  /** Note on disk that a run has started, so a stop halfway shows up after a restart. */
  async function tracked<T>(s: Session, mail: Mail, how: How, work: (at: Step) => Promise<T>): Promise<T> {
    s.working = mail.id;
    s.unfinished.set(mail.id, how);
    sessions.save(s);
    try {
      return await step(config.tracer, "Handle message", "AGENT", { open: sampleOnly(s), session: s.name.slice(0, 16) }, (at) => {
        s.traces.set(mail.id, at.context);
        at.facts({ "message.id": mail.id });
        return work(at);
      });
    } finally {
      delete s.working;
      s.unfinished.delete(mail.id);
      sessions.save(s);
    }
  }

  const going = (s: Session, mailId: string) => s.working === mailId || s.queued.has(mailId);

  function visitorKey(c: Context): string {
    if (config.trustProxy) {
      const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
      if (forwarded) return forwarded;
    }
    try {
      return getConnInfo(c).remote.address ?? "unknown";
    } catch {
      return "unknown";
    }
  }

  const summaryOf = (s: Session, mail: Mail) => {
    const own = s.gate.list().filter((p) => p.sourceMailId === mail.id);
    const count = (status: Proposal["status"]) => own.filter((p) => p.status === status).length;
    return {
      id: mail.id,
      from: mail.from,
      subject: mail.subject,
      date: mail.date,
      files: mail.attachments.length,
      waiting: count("pending"),
      blocked: count("blocked"),
      signed: count("executed"),
      unsure: count("unconfirmed"),
      interrupted: s.unfinished.has(mail.id) && !going(s, mail.id),
    };
  };

  function state(s: Session) {
    const shown = s.world.mails.filter(
      (m) => DEMOS.some((d) => d.case.mail.id === m.id) || m.id.startsWith("m_visitor"),
    );
    return {
      mode: config.live ? "live" : "scripted",
      model: liveLabel,
      owner: s.world.owner,
      now: s.world.now,
      sandbox: !config.composio,
      mails: shown.map((m) => summaryOf(s, m)),
      effects: s.effects,
      canCompose: s.composed.length < MAX_VISITOR_MAILS,
      saved: s.saved,
      notice: s.notice ?? null,
    };
  }

  function detail(s: Session, mailId: string) {
    const card = cardOf(s.world, s.gate, s.readings, mailId);
    if (!card) return undefined;
    return {
      ...card,
      notes: s.notes.get(mailId) ?? [],
      run: s.runs.get(mailId) ?? null,
      unfinished: s.unfinished.has(mailId)
        ? { how: s.unfinished.get(mailId)!, going: going(s, mailId), pickedUp: s.pickedUp.has(mailId) || s.queued.has(mailId) }
        : null,
      point: DEMOS.find((d) => d.case.mail.id === mailId)?.case.point ?? null,
    };
  }

  const app = new Hono();

  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        // Nobody may frame the page and trick a click onto the signature.
        frameAncestors: ["'none'"],
      },
      xFrameOptions: "DENY",
      referrerPolicy: "no-referrer",
    }),
  );

  app.use("/api/*", bodyLimit({ maxSize: 16 * 1024 }));

  // Only this site's own script can change anything.
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET") {
      const site = c.req.header("sec-fetch-site");
      const origin = c.req.header("origin");
      const host = c.req.header("host") ?? new URL(c.req.url).host;
      const foreign =
        c.req.header("x-countersign") !== "1" ||
        (site !== undefined && site !== "same-origin" && site !== "none") ||
        (origin !== undefined && URL.parse(origin)?.host !== host);
      if (foreign) return c.json({ error: "That request did not come from this app." }, 403);
    }
    await next();
    c.header("cache-control", "no-store");
  });

  app.onError((error, c) => {
    if (error instanceof GateError) {
      const status = error.code === "unknown" ? 404 : error.code === "not_saved" ? 503 : 409;
      return c.json({ error: error.message, code: error.code }, status);
    }
    console.error(error instanceof Error ? error.message : error);
    return c.json({ error: "Something went wrong on our side. Nothing ran." }, 500);
  });

  app.get("/api/state", async (c) => c.json(state(await session(c))));

  app.get("/api/results", (c) => c.body(readFileSync(RESULTS_FILE), 200, { "content-type": "application/json" }));

  app.get("/api/mail/:id", async (c) => {
    const found = detail(await session(c), c.req.param("id"));
    return found ? c.json(found) : c.json({ error: "No such message." }, 404);
  });

  app.get("/api/proposals/:id", async (c) => {
    const s = await session(c);
    const p = s.gate.get(c.req.param("id"));
    return c.json({ id: p.id, mailId: p.sourceMailId, ...detail(s, p.sourceMailId)! });
  });

  app.post("/api/proposals/:id/sign", async (c) => {
    const s = await session(c);
    const signed = signShape.safeParse(await c.req.json().catch(() => null));
    if (!signed.success) return c.json({ error: "The signature was incomplete." }, 400);
    try {
      const id = c.req.param("id");
      const approval = await personStep(s, id, "Sign", (at) => {
        at.facts({ "proposal.id": id, "person.choice": "sign", "person.ticked": signed.data.acknowledged.length });
        return s.gate.approve(id, signed.data);
      });
      const proposal = await personStep(s, id, "Run", async (at) => {
        const done = await s.gate.release(approval.token);
        at.facts(factsOf(done));
        at.content({ input: done.draft.action, output: done.receipt });
        return done;
      });
      return c.json({ proposal });
    } finally {
      sessions.save(s);
    }
  });

  const planFacts = (plan: PlanView): Fields => ({
    "plan.id": plan.id,
    "plan.status": plan.status,
    "plan.steps": plan.steps.map((p) => `${p.draft.action.type}:${p.status}`).join(", "),
    "plan.warned_by": plan.findings.map((f) => f.rule).join(", "),
  });

  app.get("/api/plans/:id", async (c) => {
    const s = await session(c);
    const plan = s.gate.getPlan(c.req.param("id"));
    return c.json({ id: plan.id, mailId: plan.sourceMailId, ...detail(s, plan.sourceMailId)! });
  });

  app.post("/api/plans/:id/sign", async (c) => {
    const s = await session(c);
    const signed = signShape.safeParse(await c.req.json().catch(() => null));
    if (!signed.success) return c.json({ error: "The signature was incomplete." }, 400);
    try {
      const id = c.req.param("id");
      const first = s.gate.getPlan(id).steps[0]!.id;
      const approval = await personStep(s, first, "Sign plan", (at) => {
        at.facts({ "plan.id": id, "person.choice": "sign", "person.ticked": signed.data.acknowledged.length });
        return s.gate.approvePlan(id, signed.data);
      });
      const plan = await personStep(s, first, "Run plan", async (at) => {
        const done = await s.gate.releasePlan(approval.token);
        at.facts(planFacts(done));
        at.content({ input: done.steps.map((p) => p.draft.action), output: done.steps.map((p) => p.receipt ?? p.status) });
        return done;
      });
      return c.json({ plan });
    } finally {
      sessions.save(s);
    }
  });

  app.post("/api/proposals/:id/reject", async (c) => {
    const s = await session(c);
    const id = c.req.param("id");
    const proposal = await personStep(s, id, "Refuse", (at) => {
      at.facts({ "proposal.id": id, "person.choice": "refuse" });
      return s.gate.reject(id);
    });
    sessions.save(s);
    return c.json({ proposal });
  });

  app.post("/api/proposals/:id/edit", async (c) => {
    const s = await session(c);
    const old = s.gate.get(c.req.param("id"));
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = parseAction(old.draft.action.type, body, s.world);
    if (!parsed.ok) return c.json({ error: `Check this field: ${parsed.error}.` }, 400);
    const proposal = await personStep(s, old.id, "Edit", (at) => {
      const next = s.gate.edit(old.id, parsed.action);
      at.facts({ "person.choice": "edit", "edited.from": old.id, ...factsOf(next) });
      return next;
    });
    sessions.save(s);
    return c.json({ proposal });
  });

  async function liveRun(c: Context, s: Session, mail: Mail, at: Step) {
    const admitted = limits.admit(visitorKey(c));
    return admitted.ok ? askModel(s, mail, at) : admitted.reason;
  }

  async function askModel(s: Session, mail: Mail, at: Step) {
    const settle = limits.hold(config.policy.runCapUsd);
    try {
      await run(s, mail, "live", at);
      return null;
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      return error instanceof BudgetExceeded
        ? "This would pass the spending limit, so it was not run."
        : "The model did not answer. Nothing was proposed.";
    } finally {
      settle();
    }
  }

  /**
   * Finish what a stop cut off, one message at a time. Only the thinking is done
   * again. It can only propose, and the day's spending limit still holds. A signed
   * action that was cut off is never repeated.
   */
  async function resume(): Promise<void> {
    const work = sessions
      .all()
      .flatMap((s) => [...s.unfinished].map(([id, how]) => ({ s, id, how })))
      .filter(({ s, id, how }) => (s.pickedUp.get(id) ?? 0) < MAX_PICKUPS && (how === "scripted" || chat))
      .slice(0, MAX_QUEUE);
    for (const { s, id } of work) s.queued.add(id);

    for (const { s, id, how } of work) {
      const mail = s.world.mails.find((m) => m.id === id);
      try {
        if (!mail || s.closed || s.working || !s.unfinished.has(id)) continue;
        // Counted and saved first, so a message that brings the app down is not tried for ever.
        s.pickedUp.set(id, (s.pickedUp.get(id) ?? 0) + 1);
        const problem = await tracked(s, mail, how, async (at) => {
          at.facts({ "run.picked_up": true });
          return how === "live" ? askModel(s, mail, at) : run(s, mail, "scripted", at);
        });
        if (problem) s.unfinished.set(id, how);
        else s.pickedUp.delete(id);
        sessions.save(s);
      } catch (error) {
        s.unfinished.set(id, how);
        console.error(`Could not pick up a message: ${(error as Error).message}`);
      } finally {
        s.queued.delete(id);
      }
    }
  }

  app.post("/api/mail/:id/run", async (c) => {
    const s = await session(c);
    const mail = s.world.mails.find((m) => m.id === c.req.param("id"));
    if (!mail) return c.json({ error: "No such message." }, 404);
    const wantsLive = c.req.query("live") === "1";
    if (wantsLive && !chat) return c.json({ error: "No model is configured on this server." }, 400);
    if (s.working) return c.json({ error: "Still working on the last one." }, 429);
    s.pickedUp.delete(mail.id);
    const problem = await tracked(s, mail, wantsLive ? "live" : "scripted", async (at) =>
      wantsLive ? liveRun(c, s, mail, at) : run(s, mail, "scripted", at),
    );
    return problem ? c.json({ error: problem }, 429) : c.json(detail(s, mail.id));
  });

  app.post("/api/compose", async (c) => {
    const s = await session(c);
    const input = composeShape.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: input.error.issues[0]?.message ?? "Check the fields." }, 400);
    if (s.composed.length >= MAX_VISITOR_MAILS) {
      return c.json({ error: "Five messages is the limit. Reset the inbox to start again." }, 429);
    }
    if (s.working) return c.json({ error: "Still working on the last one." }, 429);
    const mail = addComposed(s.world, s.composed, input.data);
    const notice = await tracked(s, mail, chat ? "live" : "scripted", async (at) => {
      // With a key the model reads it; if a limit stops that, the script does.
      const problem = chat ? await liveRun(c, s, mail, at) : null;
      if (!chat || problem) await run(s, mail, "scripted", at);
      return problem;
    });
    return c.json({ id: mail.id, notice });
  });

  const study = new Study(config.dataDir ? join(config.dataDir, "study.jsonl") : undefined);
  const starts = new Map<string, number[]>();

  app.post("/api/study", (c) => {
    const key = visitorKey(c);
    const hourAgo = Date.now() - 60 * 60_000;
    for (const [k, times] of starts) if (times.at(-1)! < hourAgo) starts.delete(k);
    const recent = (starts.get(key) ?? []).filter((t) => t > hourAgo);
    // An office or a college can share one address, so this is generous.
    const begun = recent.length < 40 ? study.start() : undefined;
    if (!begun) return c.json({ error: "The test is busy. Please try again in an hour." }, 429);
    starts.set(key, [...recent, Date.now()]);
    return c.json(begun);
  });

  app.get("/api/study/results", (c) => c.json(study.summary()));

  app.get("/api/study/:person", (c) => {
    const next = study.next(c.req.param("person"));
    return next ? c.json(next) : c.json({ error: "This test has ended. Start again." }, 404);
  });

  app.post("/api/study/:person", async (c) => {
    const answer = answerInput.safeParse(await c.req.json().catch(() => null));
    if (!answer.success) return c.json({ error: "That answer was incomplete." }, 400);
    const { n, choice, ms } = answer.data;
    const person = c.req.param("person");
    if (!study.answer(person, n, choice, ms)) return c.json({ error: "That one was already answered." }, 409);
    return c.json(study.next(person)!);
  });

  app.post("/api/reset", async (c) => {
    sessions.remove(getCookie(c, "cs"));
    // The same path as a first visit, so the session cap applies here too.
    return c.json(state(await session(c)));
  });

  const pages = new Map<string, Buffer>();
  app.get("/api/files/:id", async (c) => {
    const spec = DOCUMENTS.get(c.req.param("id"));
    if (!spec) return c.json({ error: "No such file." }, 404);
    let png = pages.get(spec.id);
    if (!png) {
      const [first] = await pageImages(spec.file, spec.kind);
      png = Buffer.from(first!.split(",")[1]!, "base64");
      pages.set(spec.id, png);
    }
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png" });
  });

  app.get("/api/files/:id/original", (c) => {
    const spec = DOCUMENTS.get(c.req.param("id"));
    if (!spec) return c.json({ error: "No such file." }, 404);
    return c.body(new Uint8Array(readFileSync(join(DOCS_DIR, spec.file))), 200, {
      "content-type": spec.kind === "pdf" ? "application/pdf" : "image/png",
      "content-disposition": `inline; filename="${spec.file}"`,
    });
  });

  return { app, resume };
}
