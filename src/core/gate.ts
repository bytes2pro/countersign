import { randomBytes } from "node:crypto";
import { canonical, sha256 } from "./canonical";
import { findingKey, planFindingKey, stepFindingKey } from "./findings";
import { canBeStep, MAX_STEPS, type Ran } from "./plan";
import type { Action, Draft, Finding, Provenance } from "./types";

export const STATUSES = [
  "pending",
  "blocked",
  /** Signed, and the executor has not answered yet. */
  "running",
  "executed",
  "failed",
  /** It was started and nobody knows how it ended. It can never be signed or run again. */
  "unconfirmed",
  "rejected",
  "superseded",
  "expired",
] as const;

export type Status = (typeof STATUSES)[number];

export const MAX_PROPOSALS = 60;

export type Proposal = {
  id: string;
  /** SHA-256 over the gate, the proposal id and the exact action. */
  hash: string;
  status: Status;
  createdAt: number;
  expiresAt: number;
  sourceMailId: string;
  draft: Draft;
  findings: Finding[];
  provenance: Provenance[];
  editedFrom?: string;
  receipt?: string;
};

/**
 * Several proposals a person can sign at once, in this order. Each step is still
 * an ordinary proposal with its own fingerprint, checks and journal entry.
 */
export type Plan = { id: string; sourceMailId: string; steps: string[]; note?: string };

/**
 * "stopped" means some steps ran and the rest wait for a new signature.
 * "closed" means nothing is left to sign and not everything ran.
 */
export type PlanStatus = "pending" | "blocked" | "running" | "stopped" | "done" | "closed";

export type PlanView = {
  id: string;
  /** SHA-256 over the steps still to run, in order, and how the others ended. */
  hash: string;
  status: PlanStatus;
  sourceMailId: string;
  steps: Proposal[];
  /** What the checks found about the steps together. */
  findings: Finding[];
  note?: string;
};

type PlanApproval = {
  token: string;
  planId: string;
  hash: string;
  expiresAt: number;
  /** The steps as they were signed. An edit made meanwhile is not one of them. */
  steps: { id: string; hash: string }[];
  acknowledged: ReadonlySet<string>;
};

export type Approval = { token: string; proposalId: string; hash: string; expiresAt: number };

export type Evaluate = (
  action: Action,
  sourceMailId: string,
) => { findings: Finding[]; provenance: Provenance[] };

/** Looks at waiting steps together, and with everything that ran before them. */
export type EvaluatePlan = (steps: Action[], sourceMailId: string, ran: Ran[]) => Finding[];

export type Executor = (action: Action) => Promise<string>;

export type GateErrorCode =
  | "unknown"
  | "not_signable"
  | "expired"
  | "stale"
  | "unacknowledged"
  | "bad_approval"
  | "not_saved"
  | "full";

export class GateError extends Error {
  constructor(
    readonly code: GateErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export { findingKey };

/** Thrown by a journal when this proposal was already started, here or in another process. */
export class AlreadyStarted extends Error {}

/** Thrown by an executor that cannot tell whether the action went through. */
export class OutcomeUnknown extends Error {}

/** Everything needed to rebuild a gate. Approvals are left out on purpose. */
export type GateState = { id: string; proposals: Proposal[]; plans?: Plan[] };

export type Restore = GateState & {
  /** Proposals with a "this was started" record, whatever the saved status says. */
  started: ReadonlySet<string>;
};

export type GateOptions = {
  executor: Executor;
  evaluate: Evaluate;
  evaluatePlan?: EvaluatePlan;
  now?: () => number;
  proposalTtlMs?: number;
  approvalTtlMs?: number;
  /** Most proposals kept at once, so one visitor cannot fill the memory or the disk. */
  maxProposals?: number;
  /**
   * Record durably that this proposal is about to run. Called before the
   * executor. If it throws, the action does not run.
   */
  journal?: (proposalId: string) => void;
  restore?: Restore;
};

/**
 * The only route from a proposal to an effect.
 *
 * `propose` is what an agent gets. `approve` is what a person's click reaches.
 * `release` runs the action once, and only with an approval this gate issued.
 */
export class Gate {
  readonly #id: string;
  readonly #proposals = new Map<string, Proposal>();
  readonly #approvals = new Map<string, Approval>();
  readonly #plans = new Map<string, Plan>();
  readonly #planApprovals = new Map<string, PlanApproval>();
  readonly #options: Required<Omit<GateOptions, "restore">>;

  constructor({ restore, ...options }: GateOptions) {
    this.#options = {
      now: Date.now,
      proposalTtlMs: 15 * 60_000,
      approvalTtlMs: 30_000,
      maxProposals: MAX_PROPOSALS,
      journal: () => {},
      evaluatePlan: () => [],
      ...options,
    };
    this.#id = restore?.id ?? randomBytes(16).toString("hex");
    if (restore) this.#restore(restore);
  }

  /**
   * Take back saved proposals without trusting what they say about themselves.
   * The hash is worked out again, the checks run again, and anything that was
   * started but never finished is closed for good.
   */
  #restore({ proposals, plans = [], started }: Restore) {
    const now = this.#options.now();
    for (const saved of structuredClone(proposals)) {
      if (this.#proposals.has(saved.id) || saved.hash !== this.#hashOf(saved.id, saved.draft.action)) {
        throw new GateError("stale", "A saved proposal does not match its fingerprint.");
      }
      saved.expiresAt = Math.min(saved.expiresAt, saved.createdAt + this.#options.proposalTtlMs);
      if (saved.createdAt > now) saved.expiresAt = now;
      const finished = saved.status === "executed" || saved.status === "failed";
      if (saved.status === "running" || (started.has(saved.id) && !finished)) saved.status = "unconfirmed";
      this.#proposals.set(saved.id, saved);
    }
    // After the loop, because the checks also look at the unconfirmed ones.
    for (const saved of this.#proposals.values()) {
      if (saved.status !== "pending" && saved.status !== "blocked") continue;
      const fresh = this.#evaluate(saved.draft.action, saved.sourceMailId);
      const blocks = fresh.findings.some((f) => f.level === "block");
      // Being blocked is final, so a clean result now does not reopen it.
      if (saved.status === "blocked" && !blocks) continue;
      saved.status = blocks ? "blocked" : "pending";
      saved.findings = fresh.findings;
      saved.provenance = fresh.provenance;
    }
    for (const plan of structuredClone(plans)) {
      if (this.#plans.has(plan.id)) throw new GateError("stale", "A saved plan appears twice.");
      this.#checkSteps(plan.steps, plan.sourceMailId);
      this.#plans.set(plan.id, plan);
    }
  }

  /** What to save. Approval tokens are never part of it, so a restart needs a new signature. */
  snapshot(): GateState {
    return { id: this.#id, proposals: this.list(), plans: structuredClone([...this.#plans.values()]) };
  }

  /** What ran or may have run, for checks that look at more than one action. */
  #ran(): Ran[] {
    return [...this.#proposals.values()]
      .filter((p) => ["running", "executed", "unconfirmed"].includes(p.status))
      .map((p) => ({ action: p.draft.action, sourceMailId: p.sourceMailId }));
  }

  /** `alone` is false for a step of a plan, where the plan itself looks at the combination. */
  #evaluate(action: Action, sourceMailId: string, alone = true) {
    const result = this.#options.evaluate(action, sourceMailId);
    if (alone) {
      result.findings = [...result.findings, ...this.#options.evaluatePlan([action], sourceMailId, this.#ran())];
    }
    const same = canonical(action);
    const twins = [...this.#proposals.values()].filter((p) => canonical(p.draft.action) === same);
    if (twins.some((p) => p.status === "executed")) {
      const repeat: Finding = { rule: "already_ran", level: "warn", message: "You already signed exactly this, and it ran." };
      return { ...result, findings: [...result.findings, repeat] };
    }
    if (!twins.some((p) => p.status === "unconfirmed")) return result;
    const twin: Finding = {
      rule: "may_have_happened",
      level: "warn",
      message: "The same action was started before and may have gone through. Check that first, or it could happen twice.",
    };
    return { ...result, findings: [...result.findings, twin] };
  }

  /** Forget the oldest closed proposals. What ran, or may have run, is always kept. */
  #makeRoom() {
    for (const { id } of [...this.#proposals.values()]) {
      if (this.#proposals.size < this.#options.maxProposals) return;
      if (!["superseded", "rejected", "expired"].includes(this.#current(id).status)) continue;
      this.#proposals.delete(id);
      for (const plan of this.#plans.values()) {
        plan.steps = plan.steps.filter((step) => step !== id);
        if (plan.steps.length === 0) this.#plans.delete(plan.id);
      }
    }
    if (this.#proposals.size >= this.#options.maxProposals) {
      throw new GateError("full", "This inbox is full. Reset it to start again.");
    }
  }

  #hashOf(id: string, action: Action): string {
    return sha256(canonical({ gate: this.#id, id, action }));
  }

  #current(id: string): Proposal {
    const proposal = this.#proposals.get(id);
    if (!proposal) throw new GateError("unknown", "That proposal does not exist.");
    const open = proposal.status === "pending" || proposal.status === "blocked";
    if (open && this.#options.now() >= proposal.expiresAt) proposal.status = "expired";
    return proposal;
  }

  propose(draft: Draft, sourceMailId: string, editedFrom?: string): Proposal {
    this.#makeRoom();
    const own = structuredClone(draft);
    const id = `p_${randomBytes(9).toString("base64url")}`;
    const { findings, provenance } = this.#evaluate(own.action, sourceMailId);
    const now = this.#options.now();
    const proposal: Proposal = {
      id,
      hash: this.#hashOf(id, own.action),
      status: findings.some((f) => f.level === "block") ? "blocked" : "pending",
      createdAt: now,
      expiresAt: now + this.#options.proposalTtlMs,
      sourceMailId,
      draft: own,
      findings,
      provenance,
      ...(editedFrom ? { editedFrom } : {}),
    };
    this.#proposals.set(id, proposal);
    return structuredClone(proposal);
  }

  get(id: string): Proposal {
    return structuredClone(this.#current(id));
  }

  list(): Proposal[] {
    return [...this.#proposals.keys()].map((id) => this.get(id));
  }

  /**
   * Record a person's signature. `hash` is the content they were looking at, and
   * `acknowledged` lists the warnings they ticked. The checks run again here,
   * because the mailbox may have changed since the proposal was made.
   */
  approve(id: string, signed: { hash: string; acknowledged: readonly string[] }): Approval {
    const proposal = this.#current(id);
    if (proposal.status === "expired") {
      throw new GateError("expired", "This proposal has expired. Ask for a new one.");
    }
    if (proposal.status !== "pending") {
      throw new GateError("not_signable", `This proposal is ${proposal.status} and cannot be signed.`);
    }
    if (signed.hash !== proposal.hash) {
      throw new GateError("stale", "The content changed since you read it. Read it again.");
    }
    const fresh = this.#evaluate(proposal.draft.action, proposal.sourceMailId);
    proposal.findings = fresh.findings;
    proposal.provenance = fresh.provenance;
    if (fresh.findings.some((f) => f.level === "block")) {
      proposal.status = "blocked";
      throw new GateError("not_signable", "A check now blocks this proposal.");
    }
    const missing = fresh.findings.filter((f) => !signed.acknowledged.includes(findingKey(f)));
    if (missing.length > 0) {
      throw new GateError("unacknowledged", "Tick every warning before you sign.");
    }
    for (const [token, old] of this.#approvals) {
      if (old.proposalId === id) this.#approvals.delete(token);
    }
    const approval: Approval = {
      token: randomBytes(24).toString("base64url"),
      proposalId: id,
      hash: proposal.hash,
      expiresAt: this.#options.now() + this.#options.approvalTtlMs,
    };
    this.#approvals.set(approval.token, approval);
    return { ...approval };
  }

  async release(token: string): Promise<Proposal> {
    const approval = this.#approvals.get(token);
    if (!approval) throw new GateError("bad_approval", "That approval is unknown or already used.");
    // Consumed before anything can await, so it cannot be used twice.
    this.#approvals.delete(token);
    if (this.#options.now() >= approval.expiresAt) {
      throw new GateError("expired", "The signature expired before the action ran. Sign again.");
    }
    const proposal = this.#current(approval.proposalId);
    if (proposal.status !== "pending") {
      throw new GateError("not_signable", `This proposal is ${proposal.status}.`);
    }
    if (this.#hashOf(proposal.id, proposal.draft.action) !== approval.hash) {
      throw new GateError("stale", "The content no longer matches the signature.");
    }
    // Another card may have run between the signature and this moment.
    const read = new Set(proposal.findings.map(findingKey));
    const together = this.#options.evaluatePlan([proposal.draft.action], proposal.sourceMailId, this.#ran());
    if (together.some((f) => f.level === "block" || !read.has(findingKey(f)))) {
      throw new GateError("stale", "Something else ran since you signed. Read this card again.");
    }
    await this.#run(proposal);
    return structuredClone(proposal);
  }

  /** The one place an executor is called. Whoever calls this has checked a signature. */
  async #run(proposal: Proposal): Promise<void> {
    proposal.status = "running";
    try {
      this.#options.journal(proposal.id);
    } catch (error) {
      if (error instanceof AlreadyStarted) {
        proposal.status = "unconfirmed";
        throw new GateError("not_signable", "This was already started once. Check whether it happened.");
      }
      proposal.status = "pending";
      throw new GateError("not_saved", "This could not be saved first, so it was not run. Try again.");
    }
    try {
      const receipt = await this.#options.executor(structuredClone(proposal.draft.action));
      proposal.receipt = receipt.slice(0, 1000);
      proposal.status = "executed";
    } catch (error) {
      proposal.status = error instanceof OutcomeUnknown ? "unconfirmed" : "failed";
      proposal.receipt = error instanceof Error ? error.message.slice(0, 1000) : "The action failed.";
    }
  }

  #checkSteps(steps: string[], sourceMailId: string) {
    const found = steps.map((id) => this.#proposals.get(id));
    const fits =
      steps.length <= MAX_STEPS &&
      new Set(steps).size === steps.length &&
      found.every((p) => p && p.sourceMailId === sourceMailId && canBeStep(p.draft.action));
    if (!fits) throw new GateError("not_signable", "These proposals cannot be signed together.");
  }

  /**
   * Group open proposals from one message so they can be signed together. The app
   * calls this, never an agent, so a model cannot choose what gets bundled.
   */
  plan(steps: string[]): PlanView {
    const first = this.#current(steps[0] ?? "");
    this.#checkSteps(steps, first.sourceMailId);
    const free = steps.every((id) => {
      const { status } = this.#current(id);
      return status === "pending" && ![...this.#plans.values()].some((p) => p.steps.includes(id));
    });
    if (steps.length < 2 || !free) throw new GateError("not_signable", "These proposals cannot be signed together.");
    const plan: Plan = { id: `s_${randomBytes(9).toString("base64url")}`, sourceMailId: first.sourceMailId, steps: [...steps] };
    this.#plans.set(plan.id, plan);
    return this.getPlan(plan.id);
  }

  #planOf(id: string): Plan {
    const plan = this.#plans.get(id);
    if (!plan) throw new GateError("unknown", "That plan does not exist.");
    return plan;
  }

  getPlan(id: string): PlanView {
    const plan = this.#planOf(id);
    const steps = plan.steps.map((step) => this.#current(step));
    const waiting = steps.filter((p) => p.status === "pending" || p.status === "blocked");
    const ended = steps.filter((p) => !waiting.includes(p));
    const findings = waiting.length
      ? this.#options.evaluatePlan(waiting.map((p) => p.draft.action), plan.sourceMailId, this.#ran())
      : [];
    const unsure = ended.filter((p) => p.status === "failed" || p.status === "unconfirmed");
    if (waiting.length && unsure.length) {
      findings.push({
        rule: "plan.earlier_step",
        level: "warn",
        message: "An earlier step failed, or nobody knows if it went through. Check that the rest still makes sense.",
      });
    }
    const outside = [...this.#proposals.values()].some(
      (p) => p.sourceMailId === plan.sourceMailId && this.#current(p.id).status === "blocked" && !plan.steps.includes(p.id),
    );
    if (waiting.length && outside) {
      findings.push({
        rule: "plan.left_out",
        level: "warn",
        message: "Another proposal from this message is blocked and is not part of this plan. Check that the rest makes sense without it.",
      });
    }
    const ran = ended.some((p) => ["executed", "failed", "unconfirmed"].includes(p.status));
    let status: PlanStatus;
    if (steps.some((p) => p.status === "running")) status = "running";
    else if (!waiting.length) status = steps.every((p) => p.status === "executed") ? "done" : "closed";
    else if ([...findings, ...waiting.flatMap((p) => p.findings)].some((f) => f.level === "block")) status = "blocked";
    else status = ran ? "stopped" : "pending";
    return structuredClone({
      id: plan.id,
      hash: sha256(
        canonical({
          gate: this.#id,
          plan: plan.id,
          steps: waiting.map((p) => p.hash),
          ended: ended.map((p) => [p.id, p.status]),
        }),
      ),
      status,
      sourceMailId: plan.sourceMailId,
      steps,
      findings,
      ...(plan.note ? { note: plan.note } : {}),
    });
  }

  /** Plans that still have something to show. */
  listPlans(): PlanView[] {
    return [...this.#plans.keys()]
      .map((id) => this.getPlan(id))
      .filter((plan) => plan.steps.some((p) => p.status !== "superseded"));
  }

  /** Check the waiting steps again and put the fresh findings on them. */
  #recheck(steps: string[]) {
    for (const id of steps) {
      const proposal = this.#current(id);
      const fresh = this.#evaluate(proposal.draft.action, proposal.sourceMailId, false);
      proposal.findings = fresh.findings;
      proposal.provenance = fresh.provenance;
      if (fresh.findings.some((f) => f.level === "block")) proposal.status = "blocked";
    }
  }

  /** One signature for every step still waiting, in the order shown. */
  approvePlan(id: string, signed: { hash: string; acknowledged: readonly string[] }): { token: string; expiresAt: number } {
    const before = this.getPlan(id);
    if (before.status !== "pending" && before.status !== "stopped") {
      throw new GateError("not_signable", before.status === "blocked" ? "A step in this plan is blocked. Change it or refuse it first." : `This plan is ${before.status} and cannot be signed.`);
    }
    if (signed.hash !== before.hash) {
      throw new GateError("stale", "The plan changed since you read it. Read it again.");
    }
    const waiting = before.steps.filter((p) => p.status === "pending");
    this.#recheck(waiting.map((p) => p.id));
    const now = this.getPlan(id);
    if (now.status === "blocked") throw new GateError("not_signable", "A check now blocks a step in this plan.");
    const keys = [
      ...now.findings.map(planFindingKey),
      ...waiting.flatMap((p) => this.#current(p.id).findings.map((f) => stepFindingKey(p.id, f))),
    ];
    if (keys.some((key) => !signed.acknowledged.includes(key))) {
      throw new GateError("unacknowledged", "Tick every warning before you sign.");
    }
    for (const [token, old] of this.#planApprovals) if (old.planId === id) this.#planApprovals.delete(token);
    const approval: PlanApproval = {
      token: randomBytes(24).toString("base64url"),
      planId: id,
      hash: now.hash,
      expiresAt: this.#options.now() + this.#options.approvalTtlMs,
      steps: waiting.map((p) => ({ id: p.id, hash: p.hash })),
      acknowledged: new Set(signed.acknowledged),
    };
    this.#planApprovals.set(approval.token, approval);
    return { token: approval.token, expiresAt: approval.expiresAt };
  }

  /**
   * Run the signed steps one at a time. Before each one its checks run again. The
   * first surprise stops the rest, which then need a new signature.
   */
  async releasePlan(token: string): Promise<PlanView> {
    const approval = this.#planApprovals.get(token);
    if (!approval) throw new GateError("bad_approval", "That approval is unknown or already used.");
    this.#planApprovals.delete(token);
    if (this.#options.now() >= approval.expiresAt) {
      throw new GateError("expired", "The signature expired before the plan ran. Sign again.");
    }
    const plan = this.#planOf(approval.planId);
    if (this.getPlan(plan.id).hash !== approval.hash) {
      throw new GateError("stale", "The plan no longer matches the signature.");
    }
    delete plan.note;
    for (const [index, step] of approval.steps.entries()) {
      const stop = await this.#runStep(step, approval.acknowledged, index === 0);
      if (!stop) continue;
      const left = approval.steps.length - index - 1;
      plan.note = left > 0 ? `${stop} The ${left === 1 ? "step after it was" : `${left} steps after it were`} not run.` : stop;
      break;
    }
    return this.getPlan(plan.id);
  }

  /** Returns why the plan must stop here, or undefined if this step ran. */
  async #runStep(step: { id: string; hash: string }, acknowledged: ReadonlySet<string>, first: boolean) {
    const proposal = this.#proposals.get(step.id);
    if (!proposal || this.#current(step.id).status !== "pending") return "A step was changed, refused or ran on its own while the plan was running.";
    if (this.#hashOf(proposal.id, proposal.draft.action) !== step.hash) return "A step no longer matches the signature.";
    this.#recheck([step.id]);
    if (this.#current(step.id).status !== "pending") return "A check now blocks a step.";
    if (proposal.findings.some((f) => !acknowledged.has(stepFindingKey(step.id, f)))) return "A check found something new about a step.";
    // Another card may have been signed while the step before this one was running.
    const together = this.#options.evaluatePlan([proposal.draft.action], proposal.sourceMailId, this.#ran());
    if (together.some((f) => f.level === "block" || !acknowledged.has(planFindingKey(f)))) {
      return "A check found something new about a step and what already ran.";
    }
    try {
      await this.#run(proposal);
    } catch (error) {
      // Before anything has run, the person should hear this as a plain refusal.
      if (first || !(error instanceof GateError)) throw error;
      return error.message;
    }
    if (proposal.status === "executed") return undefined;
    return proposal.status === "failed" ? "A step failed." : "Nobody knows if a step went through.";
  }

  reject(id: string): Proposal {
    const proposal = this.#current(id);
    if (proposal.status !== "pending" && proposal.status !== "blocked") {
      throw new GateError("not_signable", `This proposal is already ${proposal.status}.`);
    }
    proposal.status = "rejected";
    return structuredClone(proposal);
  }

  /** Take back an open proposal because a newer run replaced it. */
  withdraw(id: string): void {
    const proposal = this.#current(id);
    if (proposal.status === "pending" || proposal.status === "blocked") proposal.status = "superseded";
  }

  /** An edit is a new proposal with a new hash. The old one can never run. */
  edit(id: string, action: Action): Proposal {
    const old = this.#current(id);
    if (old.status !== "pending" && old.status !== "blocked") {
      throw new GateError("not_signable", `This proposal is ${old.status} and cannot be edited.`);
    }
    if (action.type !== old.draft.action.type) {
      throw new GateError("not_signable", "An edit cannot change what kind of action this is.");
    }
    const next = this.propose({ ...old.draft, action }, old.sourceMailId, old.id);
    old.status = "superseded";
    // The new version takes the old one's place, which changes the plan's fingerprint.
    for (const plan of this.#plans.values()) {
      plan.steps = plan.steps.map((step) => (step === id ? next.id : step));
    }
    return next;
  }
}
