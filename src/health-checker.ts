// ============================================================================
// AI-Connect - Health Checker
// Periodic upstream proxy health probing with protocol-aware checks
// ============================================================================

import { connect, type Socket } from "net";
import { connect as tlsConnect, type TLSSocket } from "tls";
import type { UpstreamStatus } from "./types.ts";
import type { UpstreamPool } from "./upstream-pool.ts";
import type { StructuredLogger } from "./logger.ts";

// --- Health Check Configuration ---

export interface HealthCheckConfig {
  enabled: boolean;
  interval: number; // seconds, default 60
  timeout: number; // seconds, default 5
}

// --- HealthChecker Implementation ---

export class HealthChecker {
  private pool: UpstreamPool | null = null;
  private config: HealthCheckConfig | null = null;
  private logger: StructuredLogger;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;

  constructor(logger: StructuredLogger) {
    this.logger = logger;
  }

  /**
   * Start periodic health checking for all upstreams in the pool.
   */
  start(pool: UpstreamPool, config: HealthCheckConfig): void {
    this.pool = pool;
    this.config = config;

    if (!config.enabled) {
      this.logger.info(
        "health_check",
        "Health check is disabled by configuration"
      );
      return;
    }

    const intervalMs = config.interval * 1000;

    this.logger.info("health_check", "Health checker started", {
      interval: config.interval,
      timeout: config.timeout,
    });

    // Run an initial check immediately
    this.checkAll();

    // Schedule periodic checks
    this.intervalTimer = setInterval(() => {
      this.checkAll();
    }, intervalMs);

    // Allow the process to exit even if the timer is still running
    if (
      this.intervalTimer &&
      typeof this.intervalTimer === "object" &&
      "unref" in this.intervalTimer
    ) {
      (this.intervalTimer as NodeJS.Timeout).unref();
    }
  }

  /**
   * Stop periodic health checking.
   */
  stop(): void {
    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.logger.info("health_check", "Health checker stopped");
  }

  /**
   * Check a single upstream by name and return its updated status.
   */
  async checkNow(upstreamName: string): Promise<UpstreamStatus> {
    if (!this.pool || !this.config) {
      return "unknown";
    }

    const state = this.pool.getUpstream(upstreamName);
    if (!state) {
      return "unknown";
    }

    const startTime = Date.now();
    const timeoutMs = this.config.timeout * 1000;

    try {
      const { protocol } = state.entry;
      const url = new URL(state.entry.url);
      const host = url.hostname;
      const port = parseInt(url.port, 10) || this.defaultPort(protocol);

      if (protocol === "socks5") {
        await this.probeSocks5(host, port, timeoutMs);
      } else {
        // Both "https" and "http" use HTTP CONNECT probe
        await this.probeHttpConnect(host, port, protocol === "https", timeoutMs);
      }

      const latencyMs = Date.now() - startTime;
      this.pool.updateStatus(upstreamName, "healthy");

      this.logger.info("health_check", "Upstream health check completed", {
        upstream: upstreamName,
        status: "healthy",
        latency_ms: latencyMs,
      });

      return "healthy";
    } catch (err) {
      const latencyMs = Date.now() - startTime;
      const errorMessage =
        err instanceof Error ? err.message : String(err);

      this.pool.updateStatus(upstreamName, "unhealthy", errorMessage);

      this.logger.warn("health_check", "Upstream health check failed", {
        upstream: upstreamName,
        status: "unhealthy",
        error: errorMessage,
        latency_ms: latencyMs,
      });

      return "unhealthy";
    }
  }

  // --- Internal Methods ---

  /**
   * Check all upstreams in the pool.
   */
  private checkAll(): void {
    if (!this.pool) return;

    const states = this.pool.getAllStates();
    for (const state of states) {
      // Fire and forget — each check runs independently
      this.checkNow(state.entry.name).catch(() => {
        // Errors are already handled inside checkNow
      });
    }
  }

  /**
   * Get the default port for a given protocol.
   */
  private defaultPort(protocol: "https" | "http" | "socks5"): number {
    switch (protocol) {
      case "https":
        return 443;
      case "http":
        return 8080;
      case "socks5":
        return 1080;
    }
  }

  /**
   * Probe an HTTP or HTTPS upstream by establishing a TCP/TLS connection
   * and sending an HTTP CONNECT probe request.
   *
   * For HTTPS upstreams: TLS connect, then send CONNECT probe.
   * For HTTP upstreams: plain TCP connect, then send CONNECT probe.
   *
   * Success: we receive any response from the proxy (even 4xx is fine —
   * it means the proxy is alive and responding).
   */
  private probeHttpConnect(
    host: string,
    port: number,
    useTls: boolean,
    timeoutMs: number
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let socket: Socket | TLSSocket;
      let settled = false;

      const cleanup = () => {
        if (!settled) {
          settled = true;
        }
        try {
          socket.destroy();
        } catch {
          // ignore cleanup errors
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Connection timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const onConnect = () => {
        // Send a minimal HTTP CONNECT probe request
        // We use a well-known host as the probe target
        const probeRequest =
          "CONNECT health-check.probe:443 HTTP/1.1\r\nHost: health-check.probe:443\r\n\r\n";
        socket.write(probeRequest);
      };

      const onData = () => {
        // Any response means the proxy is alive
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve();
        }
      };

      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          reject(err);
        }
      };

      const onClose = () => {
        // If connection closed before we got data, that's still a sign
        // the proxy accepted the connection (TCP handshake succeeded).
        // For a health check, a successful TCP/TLS connect is sufficient.
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };

      if (useTls) {
        socket = tlsConnect(
          {
            host,
            port,
            rejectUnauthorized: false, // Health check doesn't validate certs
          },
          onConnect
        );
      } else {
        socket = connect({ host, port }, onConnect);
      }

      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
    });
  }

  /**
   * Probe a SOCKS5 upstream by establishing a TCP connection and
   * performing a SOCKS5 version negotiation handshake.
   *
   * Sends: [0x05, 0x01, 0x00] (SOCKS5, 1 method, NO AUTH)
   * Expects: [0x05, 0x00] (SOCKS5, NO AUTH accepted)
   *
   * A successful handshake response means the SOCKS5 proxy is alive.
   */
  private probeSocks5(
    host: string,
    port: number,
    timeoutMs: number
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        if (!settled) {
          settled = true;
        }
        try {
          socket.destroy();
        } catch {
          // ignore cleanup errors
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Connection timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const socket = connect({ host, port }, () => {
        // Send SOCKS5 greeting: version 5, 1 auth method (NO AUTH = 0x00)
        const greeting = Buffer.from([0x05, 0x01, 0x00]);
        socket.write(greeting);
      });

      socket.on("data", (data: Buffer) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);

          // Validate SOCKS5 response
          if (data.length >= 2 && data[0] === 0x05) {
            // Valid SOCKS5 response — proxy is alive
            cleanup();
            resolve();
          } else {
            cleanup();
            reject(
              new Error(
                `Invalid SOCKS5 response: expected version 0x05, got 0x${data[0]?.toString(16) ?? "??"}`
              )
            );
          }
        }
      });

      socket.on("error", (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          reject(err);
        }
      });

      socket.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Connection closed before SOCKS5 handshake completed"));
        }
      });
    });
  }
}
