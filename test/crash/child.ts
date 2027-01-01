/**
 * The real server in its own process, for test/crash.test.ts to kill.
 *
 * CRASH_AT names a moment. CRASH_ON says which signed action it counts for. When it is reached the process says "AT" and stands
 * still, so the parent can kill it at exactly that point. Signed actions are
 * written to OUTBOX, which plays the outside world: it outlives the process.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { CRASH_AT = "", CRASH_ON = "1", DATA_DIR = "", OUTBOX = "", LIVE = "", MODEL_DOWN = "" } = process.env;

function freeze(): never {
  fs.writeSync(1, "AT\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  throw new Error("unreachable");
}

const { renameSync, openSync } = fs;
fs.renameSync = (from, to) => {
  const text = fs.readFileSync(from, "utf8");
  if (CRASH_AT === "saving that it will run" && text.includes('\\"status\\":\\"running\\"')) freeze();
  if (CRASH_AT === "between two steps" && /"executed\\".*"running\\"/s.test(text)) freeze();
  if (CRASH_AT === "saving the result" && text.includes('\\"status\\":\\"executed\\"')) freeze();
  renameSync(from, to);
};
fs.openSync = (path, ...rest) => {
  if (CRASH_AT === "saved, not yet marked" && /\/ran\/p_/.test(String(path))) freeze();
  return openSync(path, ...rest);
};
syncBuiltinESMExports();

const { serve } = await import("@hono/node-server");
const { createServer } = await import("../../src/server/app");

const log = (line: string) => fs.appendFileSync(OUTBOX, `${line}\n`);

/** Token Factory, faked. It reads files, then either answers or hangs. */
const fakeFactory = (async (_url: URL, init: RequestInit) => {
  const reading = String(init.body).includes("response_format");
  log(reading ? "READ" : "PLAN");
  if (!reading && CRASH_AT === "the model is thinking") {
    fs.writeSync(1, "AT\n");
    return new Promise(() => {});
  }
  if (MODEL_DOWN) return new Response("{}", { status: 400 });
  const message = reading
    ? { content: '{"document_type":"chat","visible_text":"Tuesday 19 Jan","instructions_to_software":[]}' }
    : { content: "Nothing to do." };
  return new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
}) as typeof fetch;

let actions = 0;
const { app, resume } = createServer({
  policy: { runCapUsd: 0.05, dayCapUsd: 1, perHour: 5, perDay: 15 },
  dataDir: DATA_DIR,
  ledgerFile: `${DATA_DIR}/spend.json`,
  executor: async (action) => {
    const now = ++actions === Number(CRASH_ON);
    if (now && CRASH_AT === "marked, not yet sent") freeze();
    log(`SENT ${action.type}`);
    if (now && CRASH_AT === "sent, no answer yet") freeze();
    return "Sent.";
  },
  ...(LIVE
    ? {
        live: {
          apiKey: "test-key",
          baseUrl: "https://api.tokenfactory.nebius.com/v1/",
          model: "nvidia/Nemotron-3.5-Super-VL",
        },
        fetch: fakeFactory,
      }
    : {}),
});

serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
  fs.writeSync(1, `PORT ${info.port}\n`);
  void resume();
});
