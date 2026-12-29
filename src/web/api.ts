import type { Results } from "../bench/results";
import type { Proposal } from "../core/gate";
import type { Person, Reading } from "../core/types";

export type MailSummary = {
  id: string;
  from: Person;
  subject: string;
  date: string;
  files: number;
  waiting: number;
  blocked: number;
  signed: number;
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
  notes: string[];
  run: { source: "scripted" | "model"; label: string; costUsd: number; latencyMs: number } | null;
  point: string | null;
};

export type CardData = Detail & { id: string; mailId: string };

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json", "x-countersign": "1" },
          body: JSON.stringify(body),
        }),
  }).catch(() => {
    throw new Error("The server cannot be reached. Check your connection and try again.");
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
  reject: (id: string) => request<{ proposal: Proposal }>(`/api/proposals/${id}/reject`, {}),
  edit: (id: string, action: unknown) => request<{ proposal: Proposal }>(`/api/proposals/${id}/edit`, action),
  run: (id: string, live: boolean) => request<Detail>(`/api/mail/${id}/run${live ? "?live=1" : ""}`, {}),
  compose: (mail: { name: string; email: string; subject: string; body: string }) =>
    request<{ id: string; notice: string | null }>("/api/compose", mail),
  reset: () => request<State>("/api/reset", {}),
  results: () => request<Results>("/api/results"),
};
