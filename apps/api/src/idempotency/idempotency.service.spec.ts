import { canonicalJson, hashRequest } from "./idempotency.service";

describe("request hashing", () => {
  it("ignores key order and undefined values", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: undefined } })).toBe(canonicalJson({ a: { d: [1, 2] }, b: 1 }));
  });
  it("distinguishes different bodies, methods and paths", () => {
    const base = hashRequest("POST", "/orders", { a: 1 });
    expect(hashRequest("POST", "/orders", { a: 2 })).not.toBe(base);
    expect(hashRequest("PUT", "/orders", { a: 1 })).not.toBe(base);
    expect(hashRequest("POST", "/orders/x", { a: 1 })).not.toBe(base);
    expect(hashRequest("post", "/orders", { a: 1 })).toBe(base);
  });
  it("does not confuse array order or nesting", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson({ a: [] })).not.toBe(canonicalJson({ a: {} }));
  });
  it("handles an empty body", () => {
    expect(hashRequest("POST", "/x", undefined)).toBe(hashRequest("POST", "/x", null));
  });
});
