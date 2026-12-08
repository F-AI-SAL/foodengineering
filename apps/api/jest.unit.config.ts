import type { Config } from "jest";

const config: Config = {
  moduleFileExtensions: ["js", "json", "ts"],
  rootDir: ".",
  testRegex: "\\.spec\\.ts$",
  testPathIgnorePatterns: ["\\.e2e-spec\\.ts$", "\\.int-spec\\.ts$"],
  transform: {
    "^.+\\.(t|j)s$": ["ts-jest", { tsconfig: "tsconfig.json" }]
  },
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.spec.ts", "!src/main.ts", "!src/**/*.module.ts", "!src/**/index.ts"],
  coverageDirectory: "./coverage",
  coverageReporters: ["text-summary", "lcov"],
  // Per-path gates for critical modules. Ratchet upward; never lower. Global coverage is reported, not gated.
  coverageThreshold: {
    global: {},
    "./src/feature-flags/": { statements: 95, branches: 90, functions: 95, lines: 95 }
  },
  testEnvironment: "node"
};

export default config;
