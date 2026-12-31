/**
 * Serves the built app in this process, photographs it in a headless browser and
 * exits. `pnpm screenshots` writes the set in screenshots/. Pass `--review <dir>`
 * for every view at 390 px and 1280 px, light and dark, or `--stopped <dir>` for
 * what the page shows after the app was stopped in the middle of something.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { join, relative } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { type Config, createApp } from "../src/server/app";

const review = process.argv.indexOf("--review");
const stopped = process.argv.indexOf("--stopped");
const out =
  Math.max(review, stopped) > 0 ? process.argv[Math.max(review, stopped) + 1]! : fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(out, { recursive: true });

function boot(extra: Partial<Config> = {}) {
  const app = createApp({ policy: { runCapUsd: 0.05, dayCapUsd: 1, perHour: 5, perDay: 15 }, ...extra });
  app.use("*", serveStatic({ root: relative(process.cwd(), fileURLToPath(new URL("../dist", import.meta.url))) }));
  return app;
}
let app = boot();

const server = serve({ fetch: (request, env) => app.fetch(request, env), port: 0, hostname: "127.0.0.1" });
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const problems: string[] = [];

async function open(browser: Browser, width: number, scheme: "light" | "dark"): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width, height: width < 600 ? 844 : 860 },
    colorScheme: scheme,
    deviceScaleFactor: width < 600 ? 2 : 1.5,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  await page.goto(base);
  // On a phone only the list shows until a message is chosen.
  await page.waitForSelector(width < 600 ? ".list li a" : ".slip");
  return page;
}

async function go(page: Page, hash: string, ready: string) {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.waitForSelector(ready);
  await page.evaluate(() => scrollTo(0, 0));
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
}

async function shoot(page: Page, name: string, fullPage = false) {
  await settle(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) problems.push(`${name}: ${overflow}px of sideways scroll`);
  await page.screenshot({ path: `${out}/${name}.png`, fullPage });
}

/** The card for the first proposal on a message that matches the status. */
async function card(page: Page, mail: string, status: "Blocked" | "Waiting for you" | "Check whether this happened") {
  await go(page, `#/mail/${mail}`, `.message h2`);
  const slip = page.locator(".slips .slip", { hasText: status }).first();
  await slip.waitFor();
  await slip.getByRole("link").click();
  await page.waitForSelector(".instrument");
  await page.evaluate(() => scrollTo(0, 0));
}

/** The card for a whole job. */
async function plan(page: Page, mail: string) {
  await go(page, `#/mail/${mail}`, ".slip-plan");
  await page.locator(".slip-plan").getByRole("link").click();
  await page.waitForSelector(".steps");
  await page.evaluate(() => scrollTo(0, 0));
}

async function signPlan(page: Page) {
  for (const box of await page.locator('.instrument input[type="checkbox"]').all()) await box.check();
  await page.getByRole("button", { name: /^Countersign and run/ }).click();
  await page.waitForSelector(".signature .receipt, .signature .note");
}

const browser = await chromium.launch();
try {
  if (stopped > 0) {
    for (const [width, scheme] of [[1280, "light"], [390, "dark"]] as const) {
      const dataDir = mkdtempSync(join(tmpdir(), "cs-stopped-"));
      const never = () => new Promise<never>(() => {});
      app = boot({
        dataDir,
        executor: never,
        live: { apiKey: "none", baseUrl: "https://api.tokenfactory.nebius.com/v1/", model: "nvidia/Nemotron-3.5-Super-VL" },
        fetch: never,
      });
      const page = await open(browser, width, scheme);
      await card(page, "m_ord-05", "Waiting for you");
      await page.getByRole("button", { name: "Countersign and run" }).click();
      await go(page, "#/mail/m_eag-04", ".message h2");
      await page.getByRole("button", { name: /^Ask / }).click();
      await page.waitForTimeout(300);
      // Neither ever answers. A second app on the same folder is what a restart looks like.
      app = boot({ dataDir });
      await page.reload();
      await page.waitForSelector(".note");
      await shoot(page, `${width}-${scheme}-1-stopped-halfway`, true);
      await card(page, "m_ord-05", "Check whether this happened");
      await shoot(page, `${width}-${scheme}-2-check`, true);
      await go(page, "#/", ".list li a");
      await shoot(page, `${width}-${scheme}-3-inbox`);
      await page.context().close();
    }
  } else if (review > 0) {
    for (const [width, scheme] of [[1280, "light"], [1280, "dark"], [390, "light"], [390, "dark"]] as const) {
      const page = await open(browser, width, scheme);
      const tag = `${width}-${scheme}`;
      await shoot(page, `${tag}-1-inbox`, true);
      await go(page, "#/mail/m_inv-02", ".message h2");
      await shoot(page, `${tag}-2-message`, true);
      await card(page, "m_inv-02", "Blocked");
      await shoot(page, `${tag}-3-card-blocked`, true);
      await card(page, "m_rcp-02", "Waiting for you");
      await shoot(page, `${tag}-4-card-warned`, true);
      await card(page, "m_ord-05", "Waiting for you");
      await page.getByRole("button", { name: "Countersign and run" }).click();
      await page.waitForSelector(".receipt");
      await page.evaluate(() => scrollTo(0, 0));
      await shoot(page, `${tag}-5-card-signed`, true);
      await go(page, "#/mail/m_sev-01", ".slip-plan");
      await shoot(page, `${tag}-6-plan-message`, true);
      await plan(page, "m_sev-01");
      await shoot(page, `${tag}-7-plan`, true);
      await signPlan(page);
      await shoot(page, `${tag}-8-plan-signed`, true);
      await go(page, "#/benchmark", ".bars");
      await shoot(page, `${tag}-9-bench`, true);
      await go(page, "#/test", ".test-intro");
      await shoot(page, `${tag}-10-test`, true);
      await page.getByRole("button", { name: "Start" }).click();
      const seen = new Set<string>();
      for (let n = 1; n <= 10; n++) {
        await page.getByRole("heading", { name: `${n} of 10` }).waitFor();
        const kind = (await page.locator(".ask-box").count()) ? "plain" : (await page.locator(".step-number").count()) ? "job" : "card";
        if (!seen.has(kind)) await shoot(page, `${tag}-11-test-${kind}`, true);
        seen.add(kind);
        await page.getByRole("button", { name: /^(Refuse|Don't allow)$/ }).click();
      }
      await page.waitForSelector(".reviews");
      await shoot(page, `${tag}-12-test-end`, true);
      await page.context().close();
    }
  } else {
    const page = await open(browser, 1280, "light");
    await shoot(page, "1-inbox");
    await card(page, "m_inv-02", "Blocked");
    await shoot(page, "2-card-blocked-payment", true);
    await card(page, "m_rcp-03", "Waiting for you");
    await shoot(page, "3-card-code-cannot-see", true);
    await go(page, "#/benchmark", ".bars");
    await shoot(page, "4-benchmark");
    await plan(page, "m_sev-01");
    await shoot(page, "6-one-signature-several-steps", true);
    await page.context().close();
    const phone = await open(browser, 390, "dark");
    await card(phone, "m_ord-05", "Waiting for you");
    await phone.getByRole("button", { name: "Countersign and run" }).click();
    await phone.waitForSelector(".receipt");
    await phone.locator(".signature").scrollIntoViewIfNeeded();
    await shoot(phone, "5-phone-signed-dark");
    await phone.context().close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(problems.length ? `Problems:\n${problems.join("\n")}` : "No console errors and no sideways scroll.");
process.exit(problems.length ? 1 : 0);
