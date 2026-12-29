import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { join, relative, resolve } from "node:path";
import { modelInfo } from "../agent/models";
import { assertNebiusUrl, DEFAULT_BASE_URL } from "../agent/nebius";
import { plannerKind } from "../agent/planners";
import { tracingFromEnv } from "../trace";
import { type Config, createApp } from "./app";

const env = process.env;
const number = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const dataDir = resolve(env.COUNTERSIGN_DATA_DIR || fileURLToPath(new URL("../../data", import.meta.url)));
const host = env.HOST || "0.0.0.0";
const port = number(env.PORT, 8787);

const config: Config = {
  policy: {
    runCapUsd: number(env.COUNTERSIGN_CAP_PER_RUN_USD, 0.05),
    dayCapUsd: number(env.COUNTERSIGN_CAP_PER_DAY_USD, 2),
    perHour: number(env.COUNTERSIGN_RUNS_PER_VISITOR_HOUR, 5),
    perDay: number(env.COUNTERSIGN_RUNS_PER_VISITOR_DAY, 15),
  },
  ledgerFile: join(dataDir, "spend.json"),
  dataDir,
  trustProxy: env.TRUST_PROXY === "1",
  cookieSecure: env.COOKIE_SECURE === "1",
};

if (env.NEBIUS_API_KEY) {
  const baseUrl = env.NEBIUS_BASE_URL || DEFAULT_BASE_URL;
  const model = env.COUNTERSIGN_MODEL || "nvidia/Nemotron-3.5-Super-VL";
  // Fail at start, not on a visitor's first click.
  assertNebiusUrl(baseUrl);
  modelInfo(model);
  config.live = { apiKey: env.NEBIUS_API_KEY, baseUrl, model, planner: plannerKind(env.COUNTERSIGN_PLANNER) };
}

if (env.COUNTERSIGN_EXECUTOR === "composio") {
  if (host !== "127.0.0.1" || !env.COMPOSIO_API_KEY || !env.COMPOSIO_USER_ID) {
    throw new Error("Composio runs real actions: set HOST=127.0.0.1, COMPOSIO_API_KEY and COMPOSIO_USER_ID.");
  }
  config.composio = { apiKey: env.COMPOSIO_API_KEY, userId: env.COMPOSIO_USER_ID };
}

const tracing = await tracingFromEnv(env);
if (tracing) config.tracer = tracing.tracer;

const app = createApp(config);
const dist = relative(process.cwd(), fileURLToPath(new URL("../../dist", import.meta.url))) || ".";

if (!existsSync(`${dist}/index.html`)) {
  console.warn("No built page found. Run `pnpm build` first.");
}
app.use("*", serveStatic({ root: dist }));

// Every change is already on disk, so this only waits a moment for the last traces to leave.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const patience = new Promise((resolve) => setTimeout(resolve, 2000));
    void Promise.race([tracing?.stop(), patience]).catch(() => {}).finally(() => process.exit(0));
  });
}

serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  const mode = config.live ? `live, ${config.live.model}, ${config.live.planner} planner` : "scripted sample agent, no key";
  console.log(`Countersign on http://localhost:${info.port} (${mode}${tracing ? ", traced to Future AGI" : ""})`);
});
