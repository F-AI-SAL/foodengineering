"use client";

import { useCallback, useState } from "react";
import type { OrderStatus } from "../types";
import { useRealtime, type RealtimeEvent } from "./useRealtime";

export interface TrackingUpdatePayload {
  orderId: string;
  lat?: number;
  lng?: number;
  status?: OrderStatus;
}

/** Live status and rider position for one order. The server sends the current state on subscribe, so late joiners are not blank. */
export function useTrackingChannel(orderId: string) {
  const [latestUpdate, setLatestUpdate] = useState<TrackingUpdatePayload | null>(null);

  const onEvent = useCallback(
    (event: RealtimeEvent) => {
      if (event.event === "tracking.update" || event.event === "order.status") {
        const data = event.data as TrackingUpdatePayload;
        if (data?.orderId === orderId) setLatestUpdate((prev) => ({ ...prev, ...data }));
      }
    },
    [orderId]
  );

  const { status } = useRealtime({ channels: orderId ? [`order:${orderId}`] : [], onEvent });
  return { status, latestUpdate };
}
