import type { CommsPayload } from "./comms.service";

export interface LegacyNotificationRow {
  id: string;
  channel: string;
  payloadJson: unknown;
  status: string;
}

export type LegacyMapping = { ok: true; payload: CommsPayload; dedupeKey: string } | { ok: false; reason: string };

/**
 * Maps a row of the retired notifications service's queue to a comms job. Pure.
 * The dedupe key is derived from the legacy id, so re-running the import never queues a message twice.
 */
export function mapLegacyNotification(row: LegacyNotificationRow): LegacyMapping {
  const p = (row.payloadJson ?? {}) as Record<string, unknown>;
  const dedupeKey = `legacy-notification:${row.id}`;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  if (row.channel === "email") {
    const to = str(p.to);
    const subject = str(p.subject);
    const html = typeof p.html === "string" ? p.html : undefined;
    const text = typeof p.text === "string" ? p.text : undefined;
    if (!to) return { ok: false, reason: "missing recipient" };
    if (!subject) return { ok: false, reason: "missing subject" };
    if (html === undefined && text === undefined) return { ok: false, reason: "missing body" };
    return { ok: true, dedupeKey, payload: { channel: "email", to, subject, ...(html !== undefined ? { html } : {}), ...(text !== undefined ? { text } : {}) } };
  }
  if (row.channel === "whatsapp") {
    const to = str(p.to);
    const body = str(p.body);
    if (!to) return { ok: false, reason: "missing recipient" };
    if (!body) return { ok: false, reason: "missing body" };
    return { ok: true, dedupeKey, payload: { channel: "whatsapp", to, body } };
  }
  return { ok: false, reason: `unknown channel "${row.channel}"` };
}
