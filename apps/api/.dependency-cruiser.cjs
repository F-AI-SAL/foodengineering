/**
 * Module-boundary rules (ADR-1). All rules are "warn" while existing modules are migrated to the
 * `index.ts` + `internal/` layout; promote to "error" per rule once the report is clean.
 * Convention: other modules import only from `src/<module>` (its index.ts), never `src/<module>/internal/**`.
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "warn",
      comment: "Circular dependencies make modules impossible to extract or test in isolation.",
      from: {},
      to: { circular: true }
    },
    {
      name: "not-to-other-modules-internal",
      severity: "warn",
      comment: "Import another module through its index.ts, not its internal/ directory.",
      from: { path: "^src/([^/]+)/" },
      to: { path: "^src/[^/]+/internal/", pathNot: "^src/$1/" }
    },
    {
      name: "not-to-internal-from-src-root",
      severity: "warn",
      comment: "Files at src/ root (app.module.ts, main.ts) must also use a module's public index.ts.",
      from: { path: "^src/[^/]+\\.ts$" },
      to: { path: "^src/[^/]+/internal/" }
    }
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "\\.spec\\.ts$" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    reporterOptions: { text: { highlightFocused: true } }
  }
};
