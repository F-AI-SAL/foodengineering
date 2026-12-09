"use client";

import { useEffect, useRef, useState } from "react";
import { ADMIN_API_BASE, csrfHeaders } from "../auth";

export type RealtimeStatus = "idle" | "connecting" | "open" | "closed";

export interface RealtimeEvent<T = unknown> {
  event: string;
  channel: string;
  data: T;
  ts: number;
  id: string;
  /** True when the payload was too large to push: re-fetch the resource instead. */
  truncated?: boolean;
}

interface Options {
  /** Channels to listen to, e.g. "menu" or `order:<uuid>`. Pass an empty list to stay disconnected. */
  channels: string[];
  onEvent: (event: RealtimeEvent) => void;
  /** Called after every (re)connection and when the server asks for a resync: re-fetch anything you display. */
  onResync?: () => void;
}

/** A short-lived, single-use ticket. Signed-in users get one bound to their session; visitors get an anonymous one. */
async function fetchTicket(): Promise<string | null> {
  const response = await fetch(`${ADMIN_API_BASE}/v1/realtime/tickets`, {
    method: "POST",
    credentials: "same-origin",
    headers: csrfHeaders()
  }).catch(() => null);
  if (!response?.ok) return null;
  return ((await response.json()) as { ticket: string }).ticket;
}

/**
 * Push-only realtime. The socket never sends data, only subscribe requests; all writes go through the HTTP API.
 * Reconnects with backoff and a fresh ticket each time (tickets are single-use).
 */
export function useRealtime({ channels, onEvent, onResync }: Options): { status: RealtimeStatus } {
  const url = process.env.NEXT_PUBLIC_WS_URL;
  const [status, setStatus] = useState<RealtimeStatus>("idle");
  const handlers = useRef({ onEvent, onResync });
  handlers.current = { onEvent, onResync };
  const key = channels.join("|");

  useEffect(() => {
    const wanted = key ? key.split("|") : [];
    if (!url || wanted.length === 0) return undefined;
    let cancelled = false;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const connect = async () => {
      setStatus("connecting");
      const ticket = await fetchTicket();
      if (cancelled) return;
      if (!ticket) return schedule();
      const ws = new WebSocket(`${url}${url.includes("?") ? "&" : "?"}ticket=${encodeURIComponent(ticket)}`);
      socket = ws;
      ws.addEventListener("open", () => {
        attempt = 0;
        setStatus("open");
        wanted.forEach((channel) => ws.send(JSON.stringify({ type: "subscribe", channel })));
        handlers.current.onResync?.();
      });
      ws.addEventListener("message", (message) => {
        try {
          const parsed = JSON.parse(message.data as string) as { type?: string } & Partial<RealtimeEvent>;
          if (parsed.type === "resync") handlers.current.onResync?.();
          else if (parsed.event && parsed.channel) handlers.current.onEvent(parsed as RealtimeEvent);
        } catch {
          // Ignore malformed frames.
        }
      });
      ws.addEventListener("close", () => {
        setStatus("closed");
        if (!cancelled) schedule();
      });
    };

    const schedule = () => {
      attempt += 1;
      const delay = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random() / 2);
      retry = setTimeout(() => void connect(), delay);
    };

    void connect();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      socket?.close();
    };
  }, [key, url]);

  return { status };
}
