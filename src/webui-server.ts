// ============================================================================
// AI-Connect - WebUI Server
// Implements REST API endpoints and serves the embedded SPA
// Requirements: 18.1, 18.2, 18.3, 18.4, 18.5, 18.6, 18.7, 18.8, 18.9,
//               18.10, 18.11, 18.12, 18.13, 18.14
// ============================================================================

import type {
  AppConfig,
  RoutingRule,
  StatusResponse,
  SSELogEvent,
  ConnectionStatsSnapshot,
  UpstreamState,
} from "./types.ts";
import type { ConnectionStats } from "./connection-stats.ts";
import type { ConnectionManager } from "./connection-manager.ts";
import type { StructuredLogger } from "./logger.ts";
import type { UpstreamPool } from "./upstream-pool.ts";
import type { RouteEngine } from "./route-engine.ts";
import type { ConfigManager } from "./config.ts";
import type { SystemProxyManager } from "./system-proxy-manager.ts";
import { SPA_HTML } from "./webui-spa.ts";
import { sanitizeUpstreamState, sanitizeConfig } from "./sanitize.ts";

// --- WebUI Dependencies ---

export interface WebUIDependencies {
  connectionStats: ConnectionStats;
  upstreamPool: UpstreamPool;
  routeEngine: RouteEngine;
  configManager: ConfigManager;
  logger: StructuredLogger;
  systemProxyManager: SystemProxyManager;
  connectionManager: ConnectionManager;
  startTime: Date;
}

// --- JSON Helpers ---

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status: number, errors?: string[]): Response {
  const body: { success: false; message: string; errors?: string[] } = {
    success: false,
    message,
  };
  if (errors) {
    body.errors = errors;
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// --- WebUIServer Implementation ---

export class WebUIServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private deps: WebUIDependencies | null = null;
  private config: AppConfig | null = null;
  private configFilePath: string | undefined;

  /**
   * Start the WebUI HTTP server.
   *
   * @param config - The current application config
   * @param deps - All dependencies needed by the REST API handlers
   * @param configFilePath - Optional path to the config file for persistence
   */
  async start(
    config: AppConfig,
    deps: WebUIDependencies,
    configFilePath?: string,
  ): Promise<void> {
    this.deps = deps;
    this.config = config;
    this.configFilePath = configFilePath;

    const port = config.webui?.port ?? 8080;
    const hostname = "127.0.0.1";

    try {
      this.server = Bun.serve({
        hostname,
        port,
        fetch: (req) => this.handleRequest(req),
      });

      deps.logger.info("webui_start", `WebUI server started at http://${hostname}:${port}`, {
        port,
        hostname,
      });
    } catch (err: unknown) {
      // Handle port conflict (EADDRINUSE)
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("EADDRINUSE") || errMsg.includes("address already in use")) {
        deps.logger.error(
          "webui_port_conflict",
          `WebUI port ${port} is already in use. WebUI will not be available, but proxy service continues running.`,
          { port },
        );
        // Don't re-throw — proxy service should continue
        return;
      }
      throw err;
    }
  }

  /**
   * Stop the WebUI server.
   */
  async stop(): Promise<void> {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
  }

  // --- Request Router ---

  private async handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    // Route: /api/* → REST handlers
    if (path.startsWith("/api/")) {
      return this.handleAPI(method, path, req);
    }

    // Route: / → SPA HTML
    if (path === "/") {
      return new Response(SPA_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Everything else → 404
    return errorResponse("Not Found", 404);
  }

  // --- API Router ---

  private async handleAPI(method: string, path: string, req: Request): Promise<Response> {
    try {
      // GET /api/status
      if (method === "GET" && path === "/api/status") {
        return this.handleGetStatus();
      }

      // GET /api/upstreams
      if (method === "GET" && path === "/api/upstreams") {
        return this.handleGetUpstreams();
      }

      // GET /api/rules
      if (method === "GET" && path === "/api/rules") {
        return this.handleGetRules();
      }

      // PUT /api/rules
      if (method === "PUT" && path === "/api/rules") {
        return this.handlePutRules(req);
      }

      // GET /api/config
      if (method === "GET" && path === "/api/config") {
        return this.handleGetConfig();
      }

      // PUT /api/config
      if (method === "PUT" && path === "/api/config") {
        return this.handlePutConfig(req);
      }

      // POST /api/proxy/on
      if (method === "POST" && path === "/api/proxy/on") {
        return this.handleProxyOn();
      }

      // POST /api/proxy/off
      if (method === "POST" && path === "/api/proxy/off") {
        return this.handleProxyOff();
      }

      // GET /api/stats
      if (method === "GET" && path === "/api/stats") {
        return this.handleGetStats();
      }

      // GET /api/logs (SSE)
      if (method === "GET" && path === "/api/logs") {
        return this.handleGetLogs();
      }

      return errorResponse("Not Found", 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps?.logger.error("webui_api_error", `API error: ${message}`, { path, method });
      return errorResponse("Internal Server Error", 500);
    }
  }

  // --- GET /api/status ---

  private handleGetStatus(): Response {
    const deps = this.deps!;
    const config = this.config!;

    const uptimeMs = Date.now() - deps.startTime.getTime();
    const uptimeSeconds = Math.floor(uptimeMs / 1000);

    const status: StatusResponse = {
      running: true,
      uptime: uptimeSeconds,
      listen: {
        http: {
          host: config.listen.http.host,
          port: config.listen.http.port,
        },
        socks5: {
          host: config.listen.socks5.host,
          port: config.listen.socks5.port,
        },
        webui: {
          host: "127.0.0.1",
          port: config.webui?.port ?? 8080,
        },
      },
      activeConnections: deps.connectionManager.getActiveCount(),
      pid: process.pid,
    };

    return jsonResponse(status);
  }

  // --- GET /api/upstreams ---

  private handleGetUpstreams(): Response {
    const deps = this.deps!;
    const states: UpstreamState[] = deps.upstreamPool.getAllStates();

    const serialized = states.map(sanitizeUpstreamState);

    return jsonResponse(serialized);
  }

  // --- GET /api/rules ---

  private handleGetRules(): Response {
    const config = this.config!;
    return jsonResponse(config.rules);
  }

  // --- PUT /api/rules ---

  private async handlePutRules(req: Request): Promise<Response> {
    const deps = this.deps!;
    const config = this.config!;

    // Parse request body
    let body: { rules: RoutingRule[] };
    try {
      body = await req.json() as { rules: RoutingRule[] };
    } catch {
      return errorResponse("Invalid JSON in request body", 400);
    }

    if (!body.rules || !Array.isArray(body.rules)) {
      return errorResponse("Request body must contain a 'rules' array", 400);
    }

    const newRules: RoutingRule[] = body.rules;

    // Validate rules against upstream pool
    const upstreamNames = deps.upstreamPool
      .getAllStates()
      .map((s) => s.entry.name);
    const validationErrors = deps.routeEngine.validateRules(newRules, upstreamNames);

    if (validationErrors.length > 0) {
      return errorResponse(
        "Rule validation failed",
        400,
        validationErrors.map((e) => `${e.field}: ${e.message}`),
      );
    }

    // Update RouteEngine in-memory
    deps.routeEngine.clearRules();
    for (const rule of newRules) {
      deps.routeEngine.addRule(rule);
    }

    // Update config in-memory
    config.rules = newRules;

    // Persist to config file
    await this.persistConfig(config);

    deps.logger.info("rules_updated", `Routing rules updated via WebUI (${newRules.length} rules)`, {
      ruleCount: newRules.length,
    });

    return jsonResponse({ success: true, message: `${newRules.length} rules applied` });
  }

  // --- GET /api/config ---

  private handleGetConfig(): Response {
    const config = this.config!;
    return jsonResponse(sanitizeConfig(config));
  }

  // --- PUT /api/config ---

  private async handlePutConfig(req: Request): Promise<Response> {
    const deps = this.deps!;
    const config = this.config!;

    // Parse request body
    let body: { config: Partial<AppConfig> };
    try {
      body = await req.json() as { config: Partial<AppConfig> };
    } catch {
      return errorResponse("Invalid JSON in request body", 400);
    }

    if (!body.config || typeof body.config !== "object") {
      return errorResponse("Request body must contain a 'config' object", 400);
    }

    const partialConfig = body.config;

    // Merge partial config into current config
    const merged = this.mergePartialConfig(config, partialConfig);

    // Validate the merged config
    const validation = deps.configManager.validate(merged);
    if (!validation.valid) {
      return errorResponse("Config validation failed", 400, validation.errors);
    }

    // Apply the merged config
    Object.assign(config, merged);
    this.config = config;

    // If rules changed, update RouteEngine
    if (partialConfig.rules !== undefined) {
      deps.routeEngine.clearRules();
      for (const rule of config.rules) {
        deps.routeEngine.addRule(rule);
      }
    }

    // Persist to config file
    const persistWarning = await this.persistConfig(config);

    deps.logger.info("config_updated", "Configuration updated via WebUI", {
      updatedFields: Object.keys(partialConfig),
    });

    const response: { success: boolean; message: string; warning?: string } = {
      success: true,
      message: "Configuration updated",
    };

    if (persistWarning) {
      response.warning = persistWarning;
    }

    return jsonResponse(response);
  }

  // --- POST /api/proxy/on ---

  private async handleProxyOn(): Promise<Response> {
    const deps = this.deps!;
    const config = this.config!;

    if (!deps.systemProxyManager.isSupported()) {
      return errorResponse(
        "System proxy management is only supported on macOS",
        501,
      );
    }

    try {
      const bypass = config.system_proxy?.bypass ?? [];
      await deps.systemProxyManager.applyProxy(
        {
          httpPort: config.listen.http.port,
          socksPort: config.listen.socks5.port,
          bypass,
        },
        config.rules,
      );

      deps.logger.info("proxy_on", "System proxy enabled via WebUI");
      return jsonResponse({ success: true, message: "System proxy enabled" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      // Check for permission errors
      if (message.includes("Permission denied") || message.includes("administrator privileges")) {
        return errorResponse(message, 403);
      }

      return errorResponse(`Failed to enable system proxy: ${message}`, 500);
    }
  }

  // --- POST /api/proxy/off ---

  private async handleProxyOff(): Promise<Response> {
    const deps = this.deps!;

    if (!deps.systemProxyManager.isSupported()) {
      return errorResponse(
        "System proxy management is only supported on macOS",
        501,
      );
    }

    try {
      await deps.systemProxyManager.restoreSnapshot();

      deps.logger.info("proxy_off", "System proxy disabled via WebUI");
      return jsonResponse({ success: true, message: "System proxy disabled" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      if (message.includes("Permission denied") || message.includes("administrator privileges")) {
        return errorResponse(message, 403);
      }

      return errorResponse(`Failed to disable system proxy: ${message}`, 500);
    }
  }

  // --- GET /api/stats ---

  private handleGetStats(): Response {
    const deps = this.deps!;
    const snapshot: ConnectionStatsSnapshot = deps.connectionStats.getSnapshot();
    return jsonResponse(snapshot);
  }

  // --- GET /api/logs (SSE) ---

  private handleGetLogs(): Response {
    const deps = this.deps!;

    let subscriberId: string | null = null;

    const stream = new ReadableStream({
      start(controller) {
        // Subscribe to logger events
        subscriberId = deps.logger.subscribe((event: SSELogEvent) => {
          try {
            const data = JSON.stringify(event);
            controller.enqueue(`id: ${event.id}\ndata: ${data}\n\n`);
          } catch {
            // Stream may be closed; ignore
          }
        });
      },
      cancel() {
        // Clean up subscription when client disconnects
        if (subscriberId) {
          deps.logger.unsubscribe(subscriberId);
          subscriberId = null;
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    });
  }

  // --- Config Persistence ---

  /**
   * Persist the current config to the config file.
   * Returns a warning string if persistence fails, or undefined on success.
   */
  private async persistConfig(config: AppConfig): Promise<string | undefined> {
    if (!this.configFilePath) {
      return "Config file path not set; changes are in-memory only";
    }

    try {
      const deps = this.deps!;
      const yamlOutput = deps.configManager.formatOutput(config);
      await Bun.write(this.configFilePath, yamlOutput);
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps?.logger.warn(
        "config_persist_failed",
        `Failed to persist config to file: ${message}`,
        { configFilePath: this.configFilePath },
      );
      return `Failed to persist config to file: ${message}`;
    }
  }

  // --- Partial Config Merge ---

  private mergePartialConfig(current: AppConfig, partial: Partial<AppConfig>): AppConfig {
    const merged = { ...current };

    if (partial.listen !== undefined) {
      merged.listen = {
        http: { ...current.listen.http, ...partial.listen.http },
        socks5: { ...current.listen.socks5, ...partial.listen.socks5 },
      };
    }

    if (partial.upstream !== undefined) {
      merged.upstream = partial.upstream;
    }

    if (partial.upstreams !== undefined) {
      merged.upstreams = partial.upstreams;
    }

    if (partial.pac !== undefined) {
      merged.pac = partial.pac;
    }

    if (partial.pac_refresh_interval !== undefined) {
      merged.pac_refresh_interval = partial.pac_refresh_interval;
    }

    if (partial.auth !== undefined) {
      merged.auth = partial.auth;
    }

    if (partial.rules !== undefined) {
      merged.rules = partial.rules;
    }

    if (partial.default_action !== undefined) {
      merged.default_action = partial.default_action;
    }

    if (partial.daemon !== undefined) {
      merged.daemon = { ...current.daemon, ...partial.daemon };
    }

    if (partial.log !== undefined) {
      merged.log = { ...current.log, ...partial.log };
    }

    if (partial.system_proxy !== undefined) {
      merged.system_proxy = partial.system_proxy;
    }

    if (partial.health_check !== undefined) {
      merged.health_check = { ...current.health_check, ...partial.health_check };
    }

    if (partial.webui !== undefined) {
      merged.webui = { ...current.webui, ...partial.webui };
    }

    return merged;
  }
}
