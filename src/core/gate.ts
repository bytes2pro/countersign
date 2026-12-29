import { randomBytes } from "node:crypto";
import { canonical, sha256 } from "./canonical";
import { findingKey } from "./findings";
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

export type Approval = { token: string; proposalId: string; hash: string; expiresAt: number };

export type Evaluate = (
  action: Action,
  sourceMailId: string,
) => { findings: Finding[]; provenance: Provenance[] };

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
export type GateState = { id: string; proposals: Proposal[] };

export type Restore = GateState & {
  /** Proposals with a "this was started" record, whatever the saved status says. */
  started: ReadonlySet<string>;
};

export type GateOptions = {
  executor: Executor;
  evaluate: Evaluate;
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
  readonly #options: Required<Omit<GateOptions, "restore">>;

  constructor({ restore, ...options }: GateOptions) {
    this.#options = {
      now: Date.now,
      proposalTtlMs: 15 * 60_000,
      approvalTtlMs: 30_000,
      maxProposals: MAX_PROPOSALS,
      journal: () => {},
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
  #restore({ proposals, started }: Restore) {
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
  }

  /** What to save. Approval tokens are never part of it, so a restart needs a new signature. */
  snapshot(): GateState {
    return { id: this.#id, proposals: this.list() };
  }

  #evaluate(action: Action, sourceMailId: string) {
    const result = this.#options.evaluate(action, sourceMailId);
    const same = canonical(action);
    const unsure = [...this.#proposals.values()].some(
      (p) => p.status === "unconfirmed" && canonical(p.draft.action) === same,
    );
    if (!unsure) return result;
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
      if (["superseded", "rejected", "expired"].includes(this.#current(id).status)) this.#proposals.delete(id);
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
    return structuredClone(proposal);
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
    return next;
  }
}
