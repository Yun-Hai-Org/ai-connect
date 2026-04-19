// ============================================================================
// AI-Connect - Graceful Shutdown Handler
// Handles SIGINT/SIGTERM signals for clean process termination
// Requirements: 13.1, 13.2, 13.3, 13.4, 15.4
// ============================================================================

import { unlinkSync } from "node:fs";
import type { ConnectionManager } from "./connection-manager.ts";
import type { StructuredLogger } from "./logger.ts";
import type { SystemProxyManager } from "./system-proxy-manager.ts";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

/**
 * A stoppable server — any object with a stop() method.
 */
export interface Stoppable {
  stop(): Promise<void>;
}

/**
 * Options for creating a GracefulShutdown handler.
 */
export interface GracefulShutdownOptions {
  connectionManager: ConnectionManager;
  logger: StructuredLogger;
  systemProxyManager?: SystemProxyManager;
  pidFilePath?: string;
}

/**
 * GracefulShutdown manages orderly process termination:
 *
 * 1. Stop accepting new connections on all registered servers
 * 2. Wait for active connections to drain (max 30 seconds)
 * 3. Force close remaining connections after timeout
 * 4. Clean up resources: remove PID file, restore system proxy
 * 5. Log shutdown completion
 */
export class GracefulShutdown {
  private servers: Stoppable[] = [];
  private shuttingDown = false;

  private connectionManager: ConnectionManager;
  private logger: StructuredLogger;
  private systemProxyManager?: SystemProxyManager;
  private pidFilePath?: string;

  constructor(options: GracefulShutdownOptions) {
    this.connectionManager = options.connectionManager;
    this.logger = options.logger;
    this.systemProxyManager = options.systemProxyManager;
    this.pidFilePath = options.pidFilePath;

    // Register signal handlers
    process.on("SIGINT", () => this.onSignal("SIGINT"));
    process.on("SIGTERM", () => this.onSignal("SIGTERM"));
  }

  /**
   * Register servers that should be stopped during shutdown.
   * Each server must have a stop() method that returns a Promise.
   */
  register(servers: Stoppable[]): void {
    this.servers = servers;
  }

  /**
   * Handle a shutdown signal. Prevents double-shutdown by ignoring
   * subsequent signals after the first one is received.
   */
  async onSignal(signal: "SIGINT" | "SIGTERM"): Promise<void> {
    // Prevent double-shutdown
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    this.logger.info("shutdown", `Received ${signal}, starting graceful shutdown...`, {
      signal,
    });

    // 1. Stop accepting new connections on all servers
    await this.stopServers();

    // 2. Wait for active connections to drain (max 30 seconds)
    // ConnectionManager.gracefulShutdown handles the timeout and force-close
    await this.drainConnections();

    // 3. Clean up resources
    await this.cleanup();

    // 4. Log shutdown completion
    this.logger.info("shutdown", "Shutdown complete");

    // Exit the process
    process.exit(0);
  }

  /**
   * Stop all registered servers so they no longer accept new connections.
   */
  private async stopServers(): Promise<void> {
    const stopPromises = this.servers.map(async (server) => {
      try {
        await server.stop();
      } catch (err) {
        this.logger.error("shutdown", "Error stopping server", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    await Promise.allSettled(stopPromises);
  }

  /**
   * Drain active connections with a 30-second timeout.
   * After timeout, ConnectionManager force-closes remaining connections.
   */
  private async drainConnections(): Promise<void> {
    const activeCount = this.connectionManager.getActiveCount();
    if (activeCount > 0) {
      this.logger.info("shutdown", `Waiting for ${activeCount} active connection(s) to complete...`, {
        activeConnections: activeCount,
      });
    }

    try {
      await this.connectionManager.gracefulShutdown(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    } catch (err) {
      this.logger.error("shutdown", "Error during connection draining", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Clean up resources:
   * - Remove PID file if it exists
   * - Restore system proxy if SystemProxyManager was provided
   */
  private async cleanup(): Promise<void> {
    // Remove PID file
    if (this.pidFilePath) {
      try {
        unlinkSync(this.pidFilePath);
      } catch {
        // PID file may not exist — that's fine
      }
    }

    // Restore system proxy settings
    if (this.systemProxyManager) {
      try {
        await this.systemProxyManager.restoreSnapshot();
        this.logger.info("shutdown", "System proxy settings restored");
      } catch (err) {
        this.logger.error("shutdown", "Failed to restore system proxy settings", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
