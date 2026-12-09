"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWebSocketToken } from "../auth";

export type WebSocketStatus = "idle" | "connecting" | "open" | "closed" | "error";

export interface WebSocketMessage<T> {
  event: string;
  data: T;
}

interface UseWebSocketOptions<T> {
  url?: string;
  onMessage?: (message: WebSocketMessage<T>) => void;
}

export function useWebSocket<T>(options: UseWebSocketOptions<T> = {}) {
  const envUrl = process.env.NEXT_PUBLIC_WS_URL;
  const { url = envUrl, onMessage } = options;
  const socketRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<WebSocketStatus>("idle");

  useEffect(() => {
    if (!url) {
      setStatus("error");
      return undefined;
    }

    let cancelled = false;
    let socket: WebSocket | null = null;
    setStatus("connecting");

    void (async () => {
      // Signed-in users get a short-lived token; anonymous visitors (order tracking) connect without one.
      const token = await fetchWebSocketToken();
      if (cancelled) {
        return;
      }
      const wsUrl = token ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : url;
      socket = new WebSocket(wsUrl);
      socketRef.current = socket;
      socket.addEventListener("open", () => setStatus("open"));
      socket.addEventListener("close", () => setStatus("closed"));
      socket.addEventListener("error", () => setStatus("error"));
      socket.addEventListener("message", (event) => {
        try {
          const parsed = JSON.parse(event.data as string) as WebSocketMessage<T>;
          onMessage?.(parsed);
        } catch {
          // Ignore malformed messages from the server.
        }
      });
    })();

    return () => {
      cancelled = true;
      socket?.close();
    };
  }, [onMessage, url]);

  const send = useCallback((event: string, data: unknown) => {
    if (!socketRef.current || socketRef.current.readyState !== WebSocket.OPEN) {
      return;
    }

    socketRef.current.send(JSON.stringify({ event, data }));
  }, []);

  return { status, send };
}
