import type { Config } from "jest";

const config: Config = {
  moduleFileExtensions: ["js", "json", "ts"],
  rootDir: ".",
  testRegex: "\\.int-spec\\.ts$",
  transform: {
    "^.+\\.(t|j)s$": ["ts-jest", { tsconfig: "tsconfig.json" }]
  },
  moduleNameMapper: {
    "^file-type$": "<rootDir>/test/mocks/file-type.ts"
  },
  globalSetup: "<rootDir>/test/integration/global-setup.ts",
  globalTeardown: "<rootDir>/test/integration/global-teardown.ts",
  setupFiles: ["<rootDir>/test/integration/setup-env.ts"],
  testEnvironment: "node",
  // One shared database schema per run: files must not run concurrently.
  maxWorkers: 1,
  testTimeout: 30000,
  forceExit: true
};

export default config;
