import { describe, test, expect } from "bun:test";
import { createConnectionManager } from "./connection-manager.ts";
import type { ActiveConnection } from "./types.ts";

function makeConn(overrides: Partial<ActiveConnection> = {}): ActiveConnection {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    clientAddr: overrides.clientAddr ?? "127.0.0.1",
    targetHost: overrides.targetHost ?? "example.com",
    targetPort: overrides.targetPort ?? 443,
    protocol: overrides.protocol ?? "https-tunnel",
    upstream: overrides.upstream,
    startTime: overrides.startTime ?? new Date(),
  };
}

describe("ConnectionManager", () => {
  test("starts with zero active connections", () => {
    const mgr = createConnectionManager();
    expect(mgr.getActiveCount()).toBe(0);
    expect(mgr.getActiveConnections()).toEqual([]);
  });

  test("track adds a connection", () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);
    expect(mgr.getActiveCount()).toBe(1);
    expect(mgr.getActiveConnections()).toEqual([conn]);
  });

  test("release removes a connection", () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);
    mgr.release("c1");
    expect(mgr.getActiveCount()).toBe(0);
    expect(mgr.getActiveConnections()).toEqual([]);
  });

  test("release with unknown id is a no-op", () => {
    const mgr = createConnectionManager();
    mgr.release("nonexistent");
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("tracks multiple concurrent connections", () => {
    const mgr = createConnectionManager();
    const c1 = makeConn({ id: "c1" });
    const c2 = makeConn({ id: "c2" });
    const c3 = makeConn({ id: "c3" });
    mgr.track(c1);
    mgr.track(c2);
    mgr.track(c3);
    expect(mgr.getActiveCount()).toBe(3);
    mgr.release("c2");
    expect(mgr.getActiveCount()).toBe(2);
    const ids = mgr.getActiveConnections().map((c) => c.id);
    expect(ids).toContain("c1");
    expect(ids).toContain("c3");
    expect(ids).not.toContain("c2");
  });

  test("isShuttingDown returns false initially", () => {
    const mgr = createConnectionManager();
    expect(mgr.isShuttingDown()).toBe(false);
  });

  test("gracefulShutdown resolves immediately when no connections", async () => {
    const mgr = createConnectionManager();
    await mgr.gracefulShutdown(1000);
    expect(mgr.isShuttingDown()).toBe(true);
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("track is ignored after shutdown starts", async () => {
    const mgr = createConnectionManager();
    await mgr.gracefulShutdown(100);
    const conn = makeConn({ id: "late" });
    mgr.track(conn);
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("gracefulShutdown waits for connections to drain", async () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);

    // Release the connection after a short delay
    setTimeout(() => mgr.release("c1"), 50);

    await mgr.gracefulShutdown(5000);
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("gracefulShutdown force-closes after timeout", async () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);

    let forceClosed = false;
    mgr.onClose("c1", () => {
      forceClosed = true;
    });

    // Don't release — let the timeout expire
    await mgr.gracefulShutdown(200);
    expect(forceClosed).toBe(true);
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("gracefulShutdown force-closes connections without callbacks", async () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);

    // No close callback registered
    await mgr.gracefulShutdown(200);
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("onClose callback errors are swallowed during force-close", async () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);

    mgr.onClose("c1", () => {
      throw new Error("close error");
    });

    // Should not throw
    await mgr.gracefulShutdown(200);
    expect(mgr.getActiveCount()).toBe(0);
  });

  test("onClose with unknown connId is a no-op", () => {
    const mgr = createConnectionManager();
    // Should not throw
    mgr.onClose("nonexistent", () => {});
  });

  test("getActiveConnections returns copies, not internal references", () => {
    const mgr = createConnectionManager();
    const conn = makeConn({ id: "c1" });
    mgr.track(conn);

    const list1 = mgr.getActiveConnections();
    const list2 = mgr.getActiveConnections();
    expect(list1).not.toBe(list2);
    expect(list1).toEqual(list2);
  });
});
