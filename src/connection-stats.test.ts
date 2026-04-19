import { describe, test, expect, beforeEach } from "bun:test";
import { createConnectionStats, type ConnectionStats } from "./connection-stats.ts";

describe("ConnectionStats", () => {
  let stats: ConnectionStats;

  beforeEach(() => {
    stats = createConnectionStats();
  });

  describe("initial state", () => {
    test("getSnapshot returns all zeros when no data recorded", () => {
      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(0);
      expect(snap.successRequests).toBe(0);
      expect(snap.failedRequests).toBe(0);
      expect(snap.bytesUpstream).toBe(0);
      expect(snap.bytesDownstream).toBe(0);
      expect(Object.keys(snap.byUpstream)).toHaveLength(0);
    });
  });

  describe("recordRequest", () => {
    test("tracks a successful request", () => {
      stats.recordRequest("primary", true);
      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(1);
      expect(snap.successRequests).toBe(1);
      expect(snap.failedRequests).toBe(0);
      expect(snap.byUpstream["primary"].totalRequests).toBe(1);
      expect(snap.byUpstream["primary"].successRequests).toBe(1);
      expect(snap.byUpstream["primary"].failedRequests).toBe(0);
    });

    test("tracks a failed request", () => {
      stats.recordRequest("primary", false);
      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(1);
      expect(snap.successRequests).toBe(0);
      expect(snap.failedRequests).toBe(1);
      expect(snap.byUpstream["primary"].failedRequests).toBe(1);
    });

    test("tracks direct connections", () => {
      stats.recordRequest("direct", true);
      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(1);
      expect(snap.byUpstream["direct"].totalRequests).toBe(1);
    });

    test("accumulates across multiple upstreams", () => {
      stats.recordRequest("primary", true);
      stats.recordRequest("backup", false);
      stats.recordRequest("direct", true);
      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(3);
      expect(snap.successRequests).toBe(2);
      expect(snap.failedRequests).toBe(1);
      expect(Object.keys(snap.byUpstream)).toHaveLength(3);
    });
  });

  describe("recordTraffic", () => {
    test("tracks upstream and downstream bytes", () => {
      stats.recordTraffic("primary", 100, 200);
      const snap = stats.getSnapshot();
      expect(snap.bytesUpstream).toBe(100);
      expect(snap.bytesDownstream).toBe(200);
      expect(snap.byUpstream["primary"].bytesUpstream).toBe(100);
      expect(snap.byUpstream["primary"].bytesDownstream).toBe(200);
    });

    test("accumulates traffic across calls", () => {
      stats.recordTraffic("primary", 100, 200);
      stats.recordTraffic("primary", 50, 150);
      const snap = stats.getSnapshot();
      expect(snap.bytesUpstream).toBe(150);
      expect(snap.bytesDownstream).toBe(350);
      expect(snap.byUpstream["primary"].bytesUpstream).toBe(150);
      expect(snap.byUpstream["primary"].bytesDownstream).toBe(350);
    });

    test("accumulates traffic across upstreams", () => {
      stats.recordTraffic("primary", 100, 200);
      stats.recordTraffic("backup", 50, 80);
      const snap = stats.getSnapshot();
      expect(snap.bytesUpstream).toBe(150);
      expect(snap.bytesDownstream).toBe(280);
    });
  });

  describe("getSnapshot aggregation", () => {
    test("global totals equal sum of per-upstream totals", () => {
      stats.recordRequest("primary", true);
      stats.recordRequest("primary", false);
      stats.recordRequest("backup", true);
      stats.recordRequest("direct", true);
      stats.recordTraffic("primary", 100, 200);
      stats.recordTraffic("backup", 50, 80);
      stats.recordTraffic("direct", 30, 60);

      const snap = stats.getSnapshot();

      // Verify global totals
      expect(snap.totalRequests).toBe(4);
      expect(snap.successRequests).toBe(3);
      expect(snap.failedRequests).toBe(1);
      expect(snap.bytesUpstream).toBe(180);
      expect(snap.bytesDownstream).toBe(340);

      // Verify per-upstream breakdown
      expect(snap.byUpstream["primary"].totalRequests).toBe(2);
      expect(snap.byUpstream["primary"].successRequests).toBe(1);
      expect(snap.byUpstream["primary"].failedRequests).toBe(1);
      expect(snap.byUpstream["backup"].totalRequests).toBe(1);
      expect(snap.byUpstream["backup"].successRequests).toBe(1);
      expect(snap.byUpstream["direct"].totalRequests).toBe(1);
    });
  });

  describe("reset", () => {
    test("clears all statistics", () => {
      stats.recordRequest("primary", true);
      stats.recordRequest("backup", false);
      stats.recordTraffic("primary", 100, 200);
      stats.reset();

      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(0);
      expect(snap.successRequests).toBe(0);
      expect(snap.failedRequests).toBe(0);
      expect(snap.bytesUpstream).toBe(0);
      expect(snap.bytesDownstream).toBe(0);
      expect(Object.keys(snap.byUpstream)).toHaveLength(0);
    });

    test("allows recording after reset", () => {
      stats.recordRequest("primary", true);
      stats.reset();
      stats.recordRequest("backup", false);

      const snap = stats.getSnapshot();
      expect(snap.totalRequests).toBe(1);
      expect(snap.failedRequests).toBe(1);
      expect(Object.keys(snap.byUpstream)).toHaveLength(1);
      expect(snap.byUpstream["backup"]).toBeDefined();
      expect(snap.byUpstream["primary"]).toBeUndefined();
    });
  });
});
