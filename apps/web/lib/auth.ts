/**
 * Browser session helpers. Authentication lives in httpOnly cookies set by the API (never readable from JS);
 * the only cookie scripts can read is the CSRF token, which is echoed back in the x-csrf-token header.
 */
export const ADMIN_API_BASE = "/api";

const CSRF_COOKIE_NAMES = ["__Host-fe_csrf", "fe_csrf"];

export type SessionUser = { id: string; email: string; role: string; name: string };

export function readCsrfToken(): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const jar = document.cookie.split(";").map((part) => part.trim());
  for (const name of CSRF_COOKIE_NAMES) {
    const hit = jar.find((part) => part.startsWith(`${name}=`));
    if (hit) {
      return decodeURIComponent(hit.slice(name.length + 1));
    }
  }
  return null;
}

export function csrfHeaders(): Record<string, string> {
  const token = readCsrfToken();
  return token ? { "x-csrf-token": token } : {};
}

let refreshing: Promise<boolean> | null = null;

/** Rotates the session cookies. Concurrent callers share one request. */
export function refreshSession(): Promise<boolean> {
  if (!refreshing) {
    refreshing = fetch(`${ADMIN_API_BASE}/v1/auth/refresh`, {
      method: "POST",
      credentials: "same-origin",
      headers: csrfHeaders()
    })
      .then((response) => response.ok)
      .catch(() => false)
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

/** Returns the signed-in user, or null when there is no valid session (after one refresh attempt). */
export async function fetchSessionUser(): Promise<SessionUser | null> {
  const load = () => fetch(`${ADMIN_API_BASE}/v1/auth/me`, { credentials: "same-origin" });
  let response = await load().catch(() => null);
  if (response?.status === 401 && (await refreshSession())) {
    response = await load().catch(() => null);
  }
  if (!response?.ok) {
    return null;
  }
  const body = (await response.json()) as SessionUser | { user: SessionUser };
  return "user" in body ? body.user : body;
}

export async function logout(): Promise<void> {
  await fetch(`${ADMIN_API_BASE}/v1/auth/logout`, {
    method: "POST",
    credentials: "same-origin",
    headers: csrfHeaders()
  }).catch(() => undefined);
}

/** Short-lived token for the WebSocket handshake (cookies do not reach the realtime host). */
export async function fetchWebSocketToken(): Promise<string | null> {
  const response = await fetch(`${ADMIN_API_BASE}/v1/auth/ws-token`, {
    method: "POST",
    credentials: "same-origin",
    headers: csrfHeaders()
  }).catch(() => null);
  if (!response?.ok) {
    return null;
  }
  return ((await response.json()) as { token: string }).token;
}
