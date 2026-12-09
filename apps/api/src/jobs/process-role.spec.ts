import { backgroundEnabled, parseProcessRole } from "./process-role";

describe("process role", () => {
  it("defaults to all and ignores junk", () => {
    expect(parseProcessRole(undefined)).toBe("all");
    expect(parseProcessRole("")).toBe("all");
    expect(parseProcessRole("banana")).toBe("all");
    expect(parseProcessRole(" Worker ")).toBe("worker");
    expect(parseProcessRole("WEB")).toBe("web");
  });

  it("runs background work everywhere except the web role, and honours JOBS_ENABLED=false", () => {
    expect(backgroundEnabled({})).toBe(true);
    expect(backgroundEnabled({ PROCESS_ROLE: "worker" })).toBe(true);
    expect(backgroundEnabled({ PROCESS_ROLE: "web" })).toBe(false);
    expect(backgroundEnabled({ JOBS_ENABLED: "false" })).toBe(false);
    expect(backgroundEnabled({ JOBS_ENABLED: "FALSE", PROCESS_ROLE: "worker" })).toBe(false);
  });
});
