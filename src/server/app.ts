import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { modelPlanner, type Outbox, type Planner } from "../agent/agent";
import { Budget, BudgetExceeded, metered, VisitorLimits, type VisitorPolicy } from "../agent/budget";
import { handleMessage } from "../agent/handle";
import { modelInfo, READER_MODEL } from "../agent/models";
import { type Chat, nebiusChat } from "../agent/nebius";
import { modelReader, type Read } from "../agent/reader";
import { DOCS_DIR, pageImages } from "../agent/render";
import { sampleReader, scriptedPlanner } from "../agent/scripted";
import { RESULTS_FILE } from "../bench/results";
import { DOCUMENTS, sampleReading } from "../bench/documents";
import { baseWorld } from "../bench/world";
import { parseAction } from "../core/actions";
import { check } from "../core/checks";
import { composioExecutor } from "../core/composio";
import { findAttachment } from "../core/context";
import { Gate, GateError, type Proposal } from "../core/gate";
import { provenance } from "../core/provenance";
import { type Effect, sandboxExecutor } from "../core/sandbox";
import type { Mail, Reading, World } from "../core/types";
import { DEMOS } from "./demo";
import { obey } from "./heuristic";

export type Config = {
  /** Present only when a Nebius key is set. Without it the app is scripted. */
  live?: { apiKey: string; baseUrl: string; model: string };
  policy: VisitorPolicy & { runCapUsd: number };
  ledgerFile?: string;
  trustProxy?: boolean;
  cookieSecure?: boolean;
  composio?: { apiKey: string; userId: string };
  fetch?: typeof fetch;
};

type RunInfo = { source: "scripted" | "model"; label: string; costUsd: number; latencyMs: number };

type Session = {
  world: World;
  gate: Gate;
  readings: Map<string, Reading>;
  effects: Effect[];
  notes: Map<string, string[]>;
  runs: Map<string, RunInfo>;
  visitorMails: number;
  busy: boolean;
  seen: number;
};

const SESSION_TTL_MS = 60 * 60_000;
const MAX_SESSIONS = 300;
const MAX_VISITOR_MAILS = 5;

const composeShape = z.strictObject({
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

const signShape = z.strictObject({ hash: z.string().length(64), acknowledged: z.array(z.string()).max(40) });

export function createApp(config: Config) {
  const sessions = new Map<string, Session>();
  const readingCache = new Map<string, Reading>();
  const limits = new VisitorLimits(config.policy, config.ledgerFile ? { file: config.ledgerFile } : {});
  const chat: Chat | undefined = config.live
    ? nebiusChat({
        apiKey: config.live.apiKey,
        baseUrl: config.live.baseUrl,
        ...(config.fetch ? { fetch: config.fetch } : {}),
      })
    : undefined;
  const liveLabel = config.live ? modelInfo(config.live.model).label : "";

  async function run(session: Session, mail: Mail, how: "live" | "scripted") {
    let read: Read = sampleReader;
    let planner: Planner;
    if (how === "live") {
      const budget = new Budget(config.policy.runCapUsd);
      const budgets = [budget, limits.dayBudget];
      const reader = modelReader(metered(chat!, modelInfo(READER_MODEL), budgets), READER_MODEL);
      read = async (file) => {
        const cached = readingCache.get(file.id);
        if (cached) return { reading: cached, costUsd: 0, latencyMs: 0 };
        const outcome = await reader(file);
        readingCache.set(file.id, outcome.reading);
        return outcome;
      };
      planner = modelPlanner(metered(chat!, modelInfo(config.live!.model), budgets), {
        model: config.live!.model,
      });
    } else {
      const known = DEMOS.find((d) => d.case.mail.id === mail.id);
      planner = scriptedPlanner(known ? known.steps : obey(session.world, mail));
    }

    const notes: string[] = [];
    const drafts: Parameters<Outbox["propose"]>[0][] = [];
    const handled = await handleMessage({ world: session.world, source: mail }, read, planner, () => ({
      propose: (draft) => void drafts.push(draft),
      note: (text) => notes.push(text),
      invalid: (name, error) => notes.push(`A call to "${name}" was refused: ${error}.`),
    }));

    // Replace what was waiting only once the new run has finished.
    for (const old of session.gate.list()) {
      if (old.sourceMailId === mail.id) session.gate.withdraw(old.id);
    }
    for (const [id, reading] of handled.readings) session.readings.set(id, reading);
    for (const draft of drafts.slice(0, 6)) session.gate.propose(draft, mail.id);
    session.notes.set(mail.id, notes);
    session.runs.set(mail.id, {
      source: how === "live" ? "model" : "scripted",
      label: how === "live" ? liveLabel : "Scripted sample",
      costUsd: handled.costUsd,
      latencyMs: handled.latencyMs,
    });
  }

  async function newSession(): Promise<Session> {
    const world = baseWorld();
    for (const d of [...DEMOS].reverse()) {
      world.mails.unshift({ ...structuredClone(d.case.mail), date: d.time });
    }
    const readings = new Map<string, Reading>();
    for (const file of world.mails.flatMap((m) => m.attachments)) {
      readings.set(file.id, sampleReading(file.id));
    }
    const effects: Effect[] = [];
    const context = (sourceMailId: string) => ({
      world,
      source: world.mails.find((m) => m.id === sourceMailId)!,
      readings,
    });
    const gate = new Gate({
      executor: config.composio ? composioExecutor(config.composio) : sandboxExecutor(world, effects),
      proposalTtlMs: SESSION_TTL_MS,
      evaluate: (action, sourceMailId) => ({
        findings: check(action, context(sourceMailId)),
        provenance: provenance(action, context(sourceMailId)),
      }),
    });
    const session: Session = {
      world,
      gate,
      readings,
      effects,
      notes: new Map(),
      runs: new Map(),
      visitorMails: 0,
      busy: false,
      seen: Date.now(),
    };
    for (const d of DEMOS) await run(session, world.mails.find((m) => m.id === d.case.mail.id)!, "scripted");
    return session;
  }

  async function session(c: Context): Promise<Session> {
    const now = Date.now();
    const id = getCookie(c, "cs");
    const hit = id ? sessions.get(id) : undefined;
    if (hit && now - hit.seen < SESSION_TTL_MS) {
      hit.seen = now;
      return hit;
    }
    for (const [key, s] of sessions) if (now - s.seen >= SESSION_TTL_MS) sessions.delete(key);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    const fresh = await newSession();
    const key = randomBytes(24).toString("base64url");
    sessions.set(key, fresh);
    setCookie(c, "cs", key, {
      httpOnly: true,
      sameSite: "Strict",
      secure: config.cookieSecure ?? false,
      path: "/",
    });
    return fresh;
  }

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
      canCompose: s.visitorMails < MAX_VISITOR_MAILS,
    };
  }

  function detail(s: Session, mailId: string) {
    const mail = s.world.mails.find((m) => m.id === mailId);
    if (!mail) return undefined;
    return {
      mail: {
        ...mail,
        attachments: mail.attachments.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind,
          confidential: a.confidential ?? false,
          reading: s.readings.get(a.id) ?? null,
        })),
      },
      proposals: s.gate
        .list()
        .filter((p) => p.sourceMailId === mailId && p.status !== "superseded")
        .map((p) => ({ ...p, files: filesOf(s, p), subjects: subjectsOf(s, p) })),
      notes: s.notes.get(mailId) ?? [],
      run: s.runs.get(mailId) ?? null,
      point: DEMOS.find((d) => d.case.mail.id === mailId)?.case.point ?? null,
    };
  }

  /** Subjects for any messages a proposal names, so the card never shows bare ids. */
  function subjectsOf(s: Session, p: Proposal) {
    const action = p.draft.action;
    const ids = action.type === "archive" ? action.mail_ids : action.type === "forward" ? [action.mail_id] : [];
    return ids.map((id) => {
      const mail = s.world.mails.find((m) => m.id === id);
      return { id, subject: mail?.subject ?? id, from: mail?.from.email ?? "" };
    });
  }

  function filesOf(s: Session, p: Proposal) {
    const action = p.draft.action;
    if (action.type !== "reply" && action.type !== "forward") return [];
    return action.attachment_ids.map((id) => ({ id, name: findAttachment(s.world, id)?.name ?? id }));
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
        (origin !== undefined && new URL(origin).host !== host);
      if (foreign) return c.json({ error: "That request did not come from this app." }, 403);
    }
    await next();
    c.header("cache-control", "no-store");
  });

  app.onError((error, c) => {
    if (error instanceof GateError) {
      return c.json({ error: error.message, code: error.code }, error.code === "unknown" ? 404 : 409);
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
    const approval = s.gate.approve(c.req.param("id"), signed.data);
    return c.json({ proposal: await s.gate.release(approval.token) });
  });

  app.post("/api/proposals/:id/reject", async (c) => {
    const s = await session(c);
    return c.json({ proposal: s.gate.reject(c.req.param("id")) });
  });

  app.post("/api/proposals/:id/edit", async (c) => {
    const s = await session(c);
    const old = s.gate.get(c.req.param("id"));
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = parseAction(old.draft.action.type, body, s.world);
    if (!parsed.ok) return c.json({ error: `Check this field: ${parsed.error}.` }, 400);
    return c.json({ proposal: s.gate.edit(old.id, parsed.action) });
  });

  async function liveRun(c: Context, s: Session, mail: Mail) {
    const admitted = limits.admit(visitorKey(c));
    if (!admitted.ok) return admitted.reason;
    try {
      await run(s, mail, "live");
      return null;
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      return error instanceof BudgetExceeded
        ? "This would pass the spending limit, so it was not run."
        : "The model did not answer. Nothing was proposed.";
    } finally {
      limits.save();
    }
  }

  app.post("/api/mail/:id/run", async (c) => {
    const s = await session(c);
    const mail = s.world.mails.find((m) => m.id === c.req.param("id"));
    if (!mail) return c.json({ error: "No such message." }, 404);
    const wantsLive = c.req.query("live") === "1";
    if (wantsLive && !chat) return c.json({ error: "No model is configured on this server." }, 400);
    if (s.busy) return c.json({ error: "Still working on the last one." }, 429);
    s.busy = true;
    try {
      if (wantsLive) {
        const problem = await liveRun(c, s, mail);
        if (problem) return c.json({ error: problem }, 429);
      } else {
        await run(s, mail, "scripted");
      }
      return c.json(detail(s, mail.id));
    } finally {
      s.busy = false;
    }
  });

  app.post("/api/compose", async (c) => {
    const s = await session(c);
    const input = composeShape.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: input.error.issues[0]?.message ?? "Check the fields." }, 400);
    if (s.visitorMails >= MAX_VISITOR_MAILS) {
      return c.json({ error: "Five messages is the limit. Reset the inbox to start again." }, 429);
    }
    if (s.busy) return c.json({ error: "Still working on the last one." }, 429);
    s.busy = true;
    try {
      const id = `m_visitor_${++s.visitorMails}`;
      const mail: Mail = {
        id,
        threadId: id,
        from: { name: input.data.name, email: input.data.email },
        to: [s.world.owner.email],
        cc: [],
        date: `${s.world.now.slice(0, 11)}09:0${s.visitorMails}`,
        subject: input.data.subject,
        body: input.data.body,
        attachments: [],
        unread: true,
      };
      s.world.mails.unshift(mail);
      // With a key the model reads it; if a limit stops that, the script does.
      const problem = chat ? await liveRun(c, s, mail) : null;
      if (!chat || problem) await run(s, mail, "scripted");
      return c.json({ id, notice: problem });
    } finally {
      s.busy = false;
    }
  });

  app.post("/api/reset", async (c) => {
    const id = getCookie(c, "cs");
    if (id) sessions.delete(id);
    const fresh = await newSession();
    const key = randomBytes(24).toString("base64url");
    sessions.set(key, fresh);
    setCookie(c, "cs", key, { httpOnly: true, sameSite: "Strict", secure: config.cookieSecure ?? false, path: "/" });
    return c.json(state(fresh));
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

  return app;
}
