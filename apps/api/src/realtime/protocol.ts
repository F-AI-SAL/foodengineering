/** Wire protocol between browser and server. The socket is push-only: clients may only manage subscriptions. */

export const MAX_FRAME_BYTES = 1024;
export const MAX_SUBSCRIPTIONS_PER_SOCKET = 20;
export const MAX_BAD_FRAMES = 5;

export type ClientFrame = { type: "subscribe"; channel: string } | { type: "unsubscribe"; channel: string } | { type: "pong" };

export type ParsedFrame = { ok: true; frame: ClientFrame } | { ok: false; code: "frame_too_large" | "bad_frame" | "unsupported" };

/**
 * Anything that is not subscribe / unsubscribe / pong is rejected, including the old `chat.message` and `tracking.update`
 * client messages: writes go through the authenticated HTTP API, never over this socket.
 */
export function parseClientFrame(raw: string): ParsedFrame {
  if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) return { ok: false, code: "frame_too_large" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, code: "bad_frame" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, code: "bad_frame" };
  const { type, channel } = value as { type?: unknown; channel?: unknown };
  if (type === "pong") return { ok: true, frame: { type: "pong" } };
  if (type === "subscribe" || type === "unsubscribe") {
    if (typeof channel !== "string" || !channel) return { ok: false, code: "bad_frame" };
    return { ok: true, frame: { type, channel } };
  }
  return { ok: false, code: "unsupported" };
}

export interface ServerEvent {
  event: string;
  channel: string;
  data: unknown;
  ts: number;
  id: string;
  /** Set when the payload was too large to send: the client should re-fetch the resource. */
  truncated?: boolean;
}

/** Postgres NOTIFY payloads are limited to 8000 bytes; stay well below. */
export const MAX_NOTIFY_BYTES = 7000;

export function encodeEvent(event: ServerEvent): string {
  const full = JSON.stringify(event);
  if (Buffer.byteLength(full) <= MAX_NOTIFY_BYTES) return full;
  return JSON.stringify({ ...event, data: null, truncated: true });
}
