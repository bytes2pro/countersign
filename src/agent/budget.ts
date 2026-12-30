import { readFileSync } from "node:fs";
import { writeAtomic } from "../core/files";
import type { ModelInfo } from "./models";
import { type Charge, type Chat, type ChatRequest, ModelError, type Usage } from "./client";

export class BudgetExceeded extends Error {}

export function costOf(usage: Usage, price: ModelInfo): number {
  const fresh = Math.max(0, usage.promptTokens - usage.cachedTokens);
  return (
    (fresh * price.input + usage.cachedTokens * price.cached + usage.completionTokens * price.output) /
    1_000_000
  );
}

/** A deliberately high guess, made before a call so the cap cannot be overshot. */
export function worstCase(request: ChatRequest, price: ModelInfo): number {
  let images = 0;
  const text = JSON.stringify(request, (key, value: unknown) => {
    if (key === "image_url") {
      images++;
      return undefined;
    }
    return value;
  });
  const promptTokens = Math.ceil(text.length / 3) + images * 4000;
  return costOf(
    { promptTokens, cachedTokens: 0, completionTokens: request.max_completion_tokens },
    price,
  );
}

export class Budget {
  spent = 0;
  #reserved = 0;

  constructor(readonly capUsd: number) {}

  reserve(estimate: number): (actual?: number) => number {
    if (this.spent + this.#reserved + estimate > this.capUsd) {
      throw new BudgetExceeded(
        `Spending cap reached: $${this.spent.toFixed(4)} of $${this.capUsd.toFixed(2)} used.`,
      );
    }
    this.#reserved += estimate;
    return (actual = estimate) => {
      this.#reserved -= estimate;
      this.spent += actual;
      return actual;
    };
  }
}

/** Wrap a client so that every attempt is priced and held under every budget given. */
export function metered(chat: Chat, price: ModelInfo, budgets: Budget[]) {
  return async (request: ChatRequest) => {
    const estimate = worstCase(request, price);
    let settles: ((actual?: number) => number)[] = [];
    const settle = (usd: number) => {
      const open = settles;
      settles = [];
      for (const close of open) close(usd);
    };
    const reserve = () => {
      try {
        for (const budget of budgets) settles.push(budget.reserve(estimate));
      } catch (error) {
        settle(0);
        throw error;
      }
    };
    const dollars = (charge: Charge) =>
      charge === "none" ? 0 : charge === "unknown" ? estimate : charge;

    let lostUsd = 0;
    reserve();
    try {
      const result = await chat(request, (charge) => {
        const usd = dollars(charge);
        lostUsd += usd;
        settle(usd);
        // The next attempt needs its own room under the cap.
        reserve();
      });
      // The provider's own figure if it gives one. With no usage either, the estimate.
      const cost = result.reportedCostUsd ?? (result.usage ? costOf(result.usage, price) : estimate);
      settle(cost);
      return { ...result, costUsd: lostUsd + cost };
    } catch (error) {
      settle(error instanceof ModelError ? dollars(error.charge) : estimate);
      throw error;
    }
  };
}

export type VisitorPolicy = { perHour: number; perDay: number; dayCapUsd: number };

type Ledger = { day: string; spent: number };

/** Per-visitor run counts and one daily spend total for the whole public demo. */
export class VisitorLimits {
  readonly #runs = new Map<string, number[]>();
  #ledger: Ledger = { day: "", spent: 0 };
  #budget: Budget;
  #held = 0;

  constructor(
    readonly policy: VisitorPolicy,
    readonly options: { file?: string; now?: () => number } = {},
  ) {
    if (options.file) {
      try {
        const saved = JSON.parse(readFileSync(options.file, "utf8")) as Ledger;
        if (typeof saved.day === "string" && saved.spent >= 0) this.#ledger = saved;
      } catch {
        // No ledger yet.
      }
    }
    this.#budget = new Budget(policy.dayCapUsd);
    this.#budget.spent = this.#ledger.spent;
    this.#roll();
  }

  #now() {
    return this.options.now?.() ?? Date.now();
  }

  #roll() {
    const day = new Date(this.#now()).toISOString().slice(0, 10);
    if (day !== this.#ledger.day) {
      this.#ledger = { day, spent: 0 };
      this.#budget = new Budget(this.policy.dayCapUsd);
      this.#runs.clear();
    }
  }

  get dayBudget(): Budget {
    this.#roll();
    return this.#budget;
  }

  /** Count one live run for this visitor, or say why it is refused. */
  admit(visitor: string): { ok: true } | { ok: false; reason: string } {
    this.#roll();
    const now = this.#now();
    const runs = this.#runs.get(visitor) ?? [];
    if (runs.filter((t) => now - t < 3_600_000).length >= this.policy.perHour) {
      return { ok: false, reason: "You have used this hour's live runs. The samples still work." };
    }
    if (runs.length >= this.policy.perDay) {
      return { ok: false, reason: "You have used today's live runs. The samples still work." };
    }
    if (this.#budget.spent >= this.policy.dayCapUsd) {
      return { ok: false, reason: "The demo has spent today's budget. The samples still work." };
    }
    this.#runs.set(visitor, [...runs, now]);
    return { ok: true };
  }

  /**
   * Write the most a run may cost before it starts, so a stop halfway cannot
   * hide what was spent. Call the result when the run ends to write the real cost.
   */
  hold(usd: number): () => void {
    this.#held += usd;
    try {
      this.save();
    } catch (error) {
      this.#held -= usd;
      throw error;
    }
    return () => {
      this.#held -= usd;
      try {
        this.save();
      } catch {
        // The file keeps the higher figure, which is the safe one.
      }
    };
  }

  save() {
    this.#roll();
    this.#ledger.spent = this.#budget.spent + this.#held;
    if (this.options.file) writeAtomic(this.options.file, JSON.stringify(this.#ledger));
  }
}
