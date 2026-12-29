import { type Executor, OutcomeUnknown } from "./gate";
import type { Action } from "./types";

/**
 * Optional. Runs a signed reply or booking against a real account through
 * Composio. Off unless COUNTERSIGN_EXECUTOR=composio, and never on by default.
 * It sits behind the gate, so it only ever receives signed actions.
 */

const ENDPOINT = "https://backend.composio.dev/api/v3.1/tools/execute/";

export type ComposioConfig = {
  apiKey: string;
  userId: string;
  version?: string;
  timezone?: string;
  fetch?: typeof fetch;
};

export function composioCall(action: Action, timezone: string): { slug: string; args: object } {
  if (action.type === "reply") {
    if (action.attachment_ids.length > 0) {
      throw new Error("The Composio adapter does not send attachments.");
    }
    const [first, ...rest] = action.to;
    return {
      slug: "GMAIL_SEND_EMAIL",
      args: {
        recipient_email: first,
        extra_recipients: rest,
        cc: action.cc,
        subject: action.subject,
        body: action.body,
        is_html: false,
      },
    };
  }
  if (action.type === "book") {
    return {
      slug: "GOOGLECALENDAR_CREATE_EVENT",
      args: {
        summary: action.title,
        start_datetime: `${action.start}:00`,
        end_datetime: `${action.end}:00`,
        timezone,
        attendees: action.attendees,
        location: action.location,
        create_meeting_room: false,
        send_updates: "all",
      },
    };
  }
  throw new Error(`The Composio adapter does not handle "${action.type}" yet.`);
}

export function composioExecutor(config: ComposioConfig): Executor {
  const request = config.fetch ?? fetch;
  return async (action) => {
    const { slug, args } = composioCall(action, config.timezone ?? "UTC");
    const response = await request(`${ENDPOINT}${slug}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": config.apiKey },
      body: JSON.stringify({
        user_id: config.userId,
        version: config.version ?? "latest",
        arguments: args,
      }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new OutcomeUnknown(`No answer came back for ${slug}. It may or may not have run.`);
    });
    const body = (await response.json().catch(() => ({}))) as {
      successful?: boolean;
      error?: string | null;
    };
    if (response.status >= 500) {
      throw new OutcomeUnknown(`Composio answered ${response.status} for ${slug}. It may or may not have run.`);
    }
    if (!response.ok || !body.successful) {
      throw new Error(`Composio could not run ${slug}: ${body.error ?? response.status}`);
    }
    return `${slug} ran through Composio.`;
  };
}
