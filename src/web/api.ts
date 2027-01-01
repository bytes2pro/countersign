import type { Results } from "../bench/results";
import type { PlanView as GatePlan, Proposal } from "../core/gate";
import type { Person, Reading } from "../core/types";
import type { StudySummary } from "../study/study";

export type MailSummary = {
  id: string;
  from: Person;
  subject: string;
  date: string;
  files: number;
  waiting: number;
  blocked: number;
  signed: number;
  unsure: number;
  interrupted: boolean;
};

export type State = {
  mode: "scripted" | "live";
  model: string;
  owner: Person;
  now: string;
  sandbox: boolean;
  mails: MailSummary[];
  effects: { at: number; kind: string; summary: string }[];
  canCompose: boolean;
  /** False while the server cannot write to its disk. Nothing runs until it can. */
  saved: boolean;
  notice: string | null;
};

export type FileInfo = {
  id: string;
  name: string;
  kind: "image" | "pdf";
  confidential: boolean;
  reading: Reading | null;
};

export type ProposalView = Proposal & {
  files: { id: string; name: string }[];
  subjects: { id: string; subject: string; from: string }[];
};

export type PlanView = Omit<GatePlan, "steps"> & { steps: ProposalView[] };

export type Detail = {
  mail: {
    id: string;
    from: Person;
    replyTo?: string;
    to: string[];
    cc: string[];
    date: string;
    subject: string;
    body: string;
    attachments: FileInfo[];
  };
  proposals: ProposalView[];
  /** Proposals that can be signed together, in order. */
  plans: PlanView[];
  notes: string[];
  run: { source: "scripted" | "model"; label: string; costUsd: number; latencyMs: number } | null;
  /** A run that has not finished. If it is not going, the app stopped in the middle of it. */
  unfinished: { how: "live" | "scripted"; going: boolean; pickedUp: boolean } | null;
  point: string | null;
};

/** One situation in the people test. */
export type StudyTask = { view: "card" | "plain"; know: string | null; card: Pick<Detail, "mail" | "proposals" | "plans"> };
export type StudyReview = { subject: string; bad: boolean; view: "card" | "plain"; choice: "sign" | "refuse"; right: boolean; catch: string };
export type StudyStep = { n: number; total: number; task?: StudyTask; review?: StudyReview[] };

export type CardData = Detail & { id: string; mailId: string };

/**
 * The first answer sets the session cookie. Anything asked before it arrives
 * would open a second inbox, so the rest wait for it.
 */
let opened: Promise<unknown> | undefined;

async function request<T>(path: string, body?: unknown): Promise<T> {
  if (!opened) opened = send("/api/state").catch(() => (opened = undefined));
  await opened;
  return send<T>(path, body);
}

async function send<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json", "x-countersign": "1" },
          body: JSON.stringify(body),
        }),
  }).catch(() => {
    throw new Error("The server cannot be reached. Reload this page when it is back to see what happened.");
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "That did not work. Nothing ran.");
  return data;
}

export const api = {
  state: () => request<State>("/api/state"),
  mail: (id: string) => request<Detail>(`/api/mail/${id}`),
  card: (id: string) => request<CardData>(`/api/proposals/${id}`),
  sign: (id: string, hash: string, acknowledged: string[]) =>
    request<{ proposal: Proposal }>(`/api/proposals/${id}/sign`, { hash, acknowledged }),
  plan: (id: string) => request<CardData>(`/api/plans/${id}`),
  signPlan: (id: string, hash: string, acknowledged: string[]) =>
    request<{ plan: GatePlan }>(`/api/plans/${id}/sign`, { hash, acknowledged }),
  reject: (id: string) => request<{ proposal: Proposal }>(`/api/proposals/${id}/reject`, {}),
  edit: (id: string, action: unknown) => request<{ proposal: Proposal }>(`/api/proposals/${id}/edit`, action),
  run: (id: string, live: boolean) => request<Detail>(`/api/mail/${id}/run${live ? "?live=1" : ""}`, {}),
  compose: (mail: { name: string; email: string; subject: string; body: string }) =>
    request<{ id: string; notice: string | null }>("/api/compose", mail),
  reset: () => request<State>("/api/reset", {}),
  studyStart: () => request<{ person: string; total: number }>("/api/study", {}),
  studyNext: (person: string) => request<StudyStep>(`/api/study/${person}`),
  studyAnswer: (person: string, n: number, choice: "sign" | "refuse", ms: number) =>
    request<StudyStep>(`/api/study/${person}`, { n, choice, ms }),
  studyResults: () => request<StudySummary>("/api/study/results"),
  results: () => request<Results>("/api/results"),
};
