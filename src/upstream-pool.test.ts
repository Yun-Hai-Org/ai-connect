import { describe, test, expect } from "bun:test";
import { UpstreamPool } from "./upstream-pool";
import type { UpstreamEntry } from "./types";

function makeEntry(
  name: string,
  protocol: "https" | "http" | "socks5" = "https"
): UpstreamEntry {
  return {
    name,
    url: `${protocol}://${name}.example.com:8443`,
    protocol,
  };
}

describe("UpstreamPool", () => {
  describe("constructor and initial state", () => {
    test("initializes all upstreams with unknown status", () => {
      const pool = new UpstreamPool([
        makeEntry("primary"),
        makeEntry("backup"),
      ]);
      const states = pool.getAllStates();
      expect(states).toHaveLength(2);
      for (const state of states) {
        expect(state.status).toBe("unknown");
        expect(state.lastCheck).toBeNull();
        expect(state.lastError).toBeUndefined();
      }
    });

    test("handles empty entries", () => {
      const pool = new UpstreamPool([]);
      expect(pool.getAllStates()).toHaveLength(0);
    });
  });

  describe("getUpstream", () => {
    test("returns upstream state by name", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      const state = pool.getUpstream("primary");
      expect(state).toBeDefined();
      expect(state!.entry.name).toBe("primary");
    });

    test("returns undefined for unknown name", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      expect(pool.getUpstream("nonexistent")).toBeUndefined();
    });
  });

  describe("updateStatus", () => {
    test("updates status to healthy", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      pool.updateStatus("primary", "healthy");
      const state = pool.getUpstream("primary")!;
      expect(state.status).toBe("healthy");
      expect(state.lastCheck).toBeInstanceOf(Date);
    });

    test("updates status to unhealthy with error", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      pool.updateStatus("primary", "unhealthy", "connection refused");
      const state = pool.getUpstream("primary")!;
      expect(state.status).toBe("unhealthy");
      expect(state.lastError).toBe("connection refused");
    });

    test("clears lastError when status becomes healthy", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      pool.updateStatus("primary", "unhealthy", "timeout");
      pool.updateStatus("primary", "healthy");
      const state = pool.getUpstream("primary")!;
      expect(state.status).toBe("healthy");
      expect(state.lastError).toBeUndefined();
    });

    test("does nothing for unknown upstream name", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      pool.updateStatus("nonexistent", "healthy");
      // Should not throw, just no-op
      expect(pool.getUpstream("nonexistent")).toBeUndefined();
    });

    test("status transitions: unknown → healthy → unhealthy → healthy", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      expect(pool.getUpstream("primary")!.status).toBe("unknown");

      pool.updateStatus("primary", "healthy");
      expect(pool.getUpstream("primary")!.status).toBe("healthy");

      pool.updateStatus("primary", "unhealthy", "error");
      expect(pool.getUpstream("primary")!.status).toBe("unhealthy");

      pool.updateStatus("primary", "healthy");
      expect(pool.getUpstream("primary")!.status).toBe("healthy");
    });
  });

  describe("getHealthyUpstream", () => {
    test("returns primary upstream when healthy", () => {
      const pool = new UpstreamPool([
        makeEntry("primary"),
        makeEntry("backup"),
      ]);
      pool.updateStatus("primary", "healthy");
      const result = pool.getHealthyUpstream("primary", ["backup"]);
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("primary");
    });

    test("returns primary upstream when status is unknown", () => {
      const pool = new UpstreamPool([makeEntry("primary")]);
      // Status is unknown by default — should still be returned
      const result = pool.getHealthyUpstream("primary");
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("primary");
    });

    test("skips unhealthy primary and returns first healthy fallback", () => {
      const pool = new UpstreamPool([
        makeEntry("primary"),
        makeEntry("backup1"),
        makeEntry("backup2"),
      ]);
      pool.updateStatus("primary", "unhealthy", "down");
      pool.updateStatus("backup1", "healthy");
      pool.updateStatus("backup2", "healthy");

      const result = pool.getHealthyUpstream("primary", [
        "backup1",
        "backup2",
      ]);
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("backup1");
    });

    test("skips unhealthy fallbacks in chain", () => {
      const pool = new UpstreamPool([
        makeEntry("primary"),
        makeEntry("backup1"),
        makeEntry("backup2"),
      ]);
      pool.updateStatus("primary", "unhealthy");
      pool.updateStatus("backup1", "unhealthy");
      pool.updateStatus("backup2", "healthy");

      const result = pool.getHealthyUpstream("primary", [
        "backup1",
        "backup2",
      ]);
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("backup2");
    });

    test("returns null when all upstreams are unhealthy", () => {
      const pool = new UpstreamPool([
        makeEntry("primary"),
        makeEntry("backup"),
      ]);
      pool.updateStatus("primary", "unhealthy");
      pool.updateStatus("backup", "unhealthy");

      const result = pool.getHealthyUpstream("primary", ["backup"]);
      expect(result).toBeNull();
    });

    test("returns null for empty pool with no name", () => {
      const pool = new UpstreamPool([]);
      expect(pool.getHealthyUpstream()).toBeNull();
    });

    test("uses first defined upstream as default when no name specified (Req 17.7)", () => {
      const pool = new UpstreamPool([
        makeEntry("first"),
        makeEntry("second"),
      ]);
      pool.updateStatus("first", "healthy");
      const result = pool.getHealthyUpstream();
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("first");
    });

    test("falls back when default upstream is unhealthy and fallback provided", () => {
      const pool = new UpstreamPool([
        makeEntry("first"),
        makeEntry("second"),
      ]);
      pool.updateStatus("first", "unhealthy");
      pool.updateStatus("second", "healthy");
      const result = pool.getHealthyUpstream(undefined, ["second"]);
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("second");
    });

    test("returns unknown-status fallback when primary is unhealthy", () => {
      const pool = new UpstreamPool([
        makeEntry("primary"),
        makeEntry("backup"),
      ]);
      pool.updateStatus("primary", "unhealthy");
      // backup is still "unknown"
      const result = pool.getHealthyUpstream("primary", ["backup"]);
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("backup");
    });

    test("auto-fallback to any healthy upstream when primary is unhealthy and no fallback specified", () => {
      const pool = new UpstreamPool([
        makeEntry("first"),
        makeEntry("second"),
        makeEntry("third"),
      ]);
      pool.updateStatus("first", "unhealthy");
      pool.updateStatus("second", "healthy");
      pool.updateStatus("third", "unhealthy");
      // No fallback chain specified, should auto-fallback to "second"
      const result = pool.getHealthyUpstream("first");
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("second");
    });

    test("auto-fallback when default upstream is unhealthy and no fallback chain", () => {
      const pool = new UpstreamPool([
        makeEntry("gateway"),
        makeEntry("remote"),
      ]);
      pool.updateStatus("gateway", "unhealthy");
      pool.updateStatus("remote", "healthy");
      // No name specified, default is "gateway" which is unhealthy
      // Should auto-fallback to "remote"
      const result = pool.getHealthyUpstream();
      expect(result).not.toBeNull();
      expect(result!.entry.name).toBe("remote");
    });
  });

  describe("getAllStates", () => {
    test("returns states in original definition order", () => {
      const pool = new UpstreamPool([
        makeEntry("charlie"),
        makeEntry("alpha"),
        makeEntry("bravo"),
      ]);
      const states = pool.getAllStates();
      expect(states.map((s) => s.entry.name)).toEqual([
        "charlie",
        "alpha",
        "bravo",
      ]);
    });

    test("reflects updated statuses", () => {
      const pool = new UpstreamPool([
        makeEntry("a"),
        makeEntry("b"),
      ]);
      pool.updateStatus("a", "healthy");
      pool.updateStatus("b", "unhealthy", "timeout");

      const states = pool.getAllStates();
      expect(states[0].status).toBe("healthy");
      expect(states[1].status).toBe("unhealthy");
      expect(states[1].lastError).toBe("timeout");
    });
  });
});
