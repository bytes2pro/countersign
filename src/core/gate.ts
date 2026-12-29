import { randomBytes } from "node:crypto";
import { canonical, sha256 } from "./canonical";
import { findingKey } from "./findings";
import type { Action, Draft, Finding, Provenance } from "./types";

export type Status = "pending" | "blocked" | "executed" | "failed" | "rejected" | "superseded" | "expired";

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
  | "bad_approval";

export class GateError extends Error {
  constructor(
    readonly code: GateErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export { findingKey };

export type GateOptions = {
  executor: Executor;
  evaluate: Evaluate;
  now?: () => number;
  proposalTtlMs?: number;
  approvalTtlMs?: number;
};

/**
 * The only route from a proposal to an effect.
 *
 * `propose` is what an agent gets. `approve` is what a person's click reaches.
 * `release` runs the action once, and only with an approval this gate issued.
 */
export class Gate {
  readonly #id = randomBytes(16).toString("hex");
  readonly #proposals = new Map<string, Proposal>();
  readonly #approvals = new Map<string, Approval>();
  readonly #options: Required<GateOptions>;

  constructor(options: GateOptions) {
    this.#options = {
      now: Date.now,
      proposalTtlMs: 15 * 60_000,
      approvalTtlMs: 30_000,
      ...options,
    };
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
    const own = structuredClone(draft);
    const id = `p_${randomBytes(9).toString("base64url")}`;
    const { findings, provenance } = this.#options.evaluate(own.action, sourceMailId);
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
    const fresh = this.#options.evaluate(proposal.draft.action, proposal.sourceMailId);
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
    proposal.status = "executed";
    try {
      proposal.receipt = await this.#options.executor(structuredClone(proposal.draft.action));
    } catch (error) {
      proposal.status = "failed";
      proposal.receipt = error instanceof Error ? error.message : "The action failed.";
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
    old.status = "superseded";
    return this.propose({ ...old.draft, action }, old.sourceMailId, old.id);
  }
}
