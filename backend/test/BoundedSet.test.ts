import { describe, expect, it } from "vitest";
import { BoundedSet } from "../infrastructure/BoundedSet.js";

describe("BoundedSet", () => {
  it("deduplicates recent ids", () => {
    const set = new BoundedSet<string>(3);

    set.add("a");
    set.add("a");
    set.add("a");

    expect(set.size).toBe(1);
    expect(set.has("a")).toBe(true);
  });

  it("evicts the oldest id once capacity is exceeded", () => {
    const set = new BoundedSet<string>(3);

    set.add("a");
    set.add("b");
    set.add("c");
    expect(set.size).toBe(3);

    set.add("d");

    expect(set.size).toBe(3);
    expect(set.has("a")).toBe(false);
    expect(set.has("b")).toBe(true);
    expect(set.has("c")).toBe(true);
    expect(set.has("d")).toBe(true);
  });

  it("refreshes an existing id instead of evicting it", () => {
    const set = new BoundedSet<string>(3);

    set.add("a");
    set.add("b");
    set.add("c");
    set.add("a"); // refresh a
    set.add("d"); // must evict b, the oldest

    expect(set.has("a")).toBe(true);
    expect(set.has("b")).toBe(false);
    expect(set.has("c")).toBe(true);
    expect(set.has("d")).toBe(true);
  });

  it("rejects an invalid capacity", () => {
    expect(() => new BoundedSet<string>(0)).toThrow();
    expect(() => new BoundedSet<string>(-1)).toThrow();
  });
});
