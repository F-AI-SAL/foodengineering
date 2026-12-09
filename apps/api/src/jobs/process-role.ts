export type ProcessRole = "all" | "web" | "worker";

/** PROCESS_ROLE: `all` (default, one process does everything), `web` (HTTP only), `worker` (background only). */
export function parseProcessRole(value: string | undefined): ProcessRole {
  const v = (value ?? "all").trim().toLowerCase();
  return v === "web" || v === "worker" ? v : "all";
}

/** Whether this process should run the outbox relay, the job worker and scheduled maintenance. */
export function backgroundEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.JOBS_ENABLED ?? "true").trim().toLowerCase() === "false") {
    return false;
  }
  return parseProcessRole(env.PROCESS_ROLE) !== "web";
}
