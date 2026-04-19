// ============================================================================
// ConnectionManager - Tracks active connections and supports graceful shutdown
// ============================================================================

import type { ActiveConnection } from "./types.ts";

/**
 * Callback invoked to force-close a connection during graceful shutdown.
 */
export type CloseCallback = () => void;

/**
 * ConnectionManager interface for tracking active connections
 * and performing graceful shutdown.
 */
export interface ConnectionManager {
  track(conn: ActiveConnection): void;
  release(connId: string): void;
  getActiveCount(): number;
  getActiveConnections(): ActiveConnection[];
  gracefulShutdown(timeoutMs?: number): Promise<void>;
  isShuttingDown(): boolean;
  onClose(connId: string, callback: CloseCallback): void;
}

interface TrackedConnection {
  connection: ActiveConnection;
  closeCallback?: CloseCallback;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const SHUTDOWN_POLL_INTERVAL_MS = 100;

/**
 * Creates a new ConnectionManager instance.
 *
 * Tracks active connections with unique IDs, supports registering
 * close callbacks for force-termination, and implements graceful
 * shutdown: stop accepting new connections, wait for active ones
 * up to a timeout, then force close remaining.
 */
export function createConnectionManager(): ConnectionManager {
  const connections = new Map<string, TrackedConnection>();
  let shuttingDown = false;

  return {
    /**
     * Track a new active connection. Ignored if shutting down.
     */
    track(conn: ActiveConnection): void {
      if (shuttingDown) {
        return;
      }
      connections.set(conn.id, { connection: conn });
    },

    /**
     * Release a connection by ID (called when client disconnects
     * or tunnel closes). Also removes any registered close callback.
     */
    release(connId: string): void {
      connections.delete(connId);
    },

    /**
     * Return the number of currently active connections.
     */
    getActiveCount(): number {
      return connections.size;
    },

    /**
     * Return an array of all active connections.
     */
    getActiveConnections(): ActiveConnection[] {
      return Array.from(connections.values()).map((t) => t.connection);
    },

    /**
     * Whether the manager is in shutdown mode (no new connections accepted).
     */
    isShuttingDown(): boolean {
      return shuttingDown;
    },

    /**
     * Register a close callback for a tracked connection.
     * The callback is invoked during force-close in graceful shutdown.
     */
    onClose(connId: string, callback: CloseCallback): void {
      const tracked = connections.get(connId);
      if (tracked) {
        tracked.closeCallback = callback;
      }
    },

    /**
     * Graceful shutdown:
     * 1. Set shutting-down flag (stop accepting new connections via track())
     * 2. Wait for all active connections to drain (poll every 100ms)
     * 3. If timeout expires, force-close remaining connections via their
     *    registered close callbacks, then clear the connection map.
     *
     * @param timeoutMs - Maximum time to wait for connections to drain.
     *                    Defaults to 30 000 ms.
     */
    async gracefulShutdown(timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
      shuttingDown = true;

      // If no active connections, resolve immediately
      if (connections.size === 0) {
        return;
      }

      const deadline = Date.now() + timeoutMs;

      // Poll until all connections are released or timeout
      while (connections.size > 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_POLL_INTERVAL_MS));
      }

      // Force close any remaining connections
      if (connections.size > 0) {
        for (const [id, tracked] of connections) {
          if (tracked.closeCallback) {
            try {
              tracked.closeCallback();
            } catch {
              // Swallow errors during force-close
            }
          }
        }
        connections.clear();
      }
    },
  };
}
