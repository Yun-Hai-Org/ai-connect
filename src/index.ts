// ============================================================================
// AI-Connect - Local Proxy Converter
// Main Entry Point
// Requirements: 1.1, 1.2, 1.5, 2.1, 2.2, 2.3, 8.4, 18.14, 19.6
// ============================================================================

import { parseCLIArgs, ConfigManager } from "./config.ts";
import { runCLI } from "./cli.ts";
import { StructuredLogger } from "./logger.ts";
import { RouteEngine } from "./route-engine.ts";
import { UpstreamPool } from "./upstream-pool.ts";
import { HealthChecker } from "./health-checker.ts";
import { createConnectionManager } from "./connection-manager.ts";
import { createConnectionStats } from "./connection-stats.ts";
import { PACEngine } from "./pac-engine.ts";
import { SystemProxyManager } from "./system-proxy-manager.ts";
import { HTTPProxyServer } from "./http-proxy-server.ts";
import { SOCKS5ProxyServer } from "./socks5-proxy-server.ts";
import { WebUIServer } from "./webui-server.ts";
import { DaemonManager } from "./daemon-manager.ts";
import { GracefulShutdown } from "./graceful-shutdown.ts";
import { detectGateway } from "./gateway-detection.ts";
import type { UpstreamEntry } from "./types.ts";

// --- Startup Banner ---

function printBanner(
  httpHost: string,
  httpPort: number,
  socksHost: string,
  socksPort: number,
  webuiPort: number,
): void {
  console.log("");
  console.log("==========================================================");
  console.log("  AI-Connect 代理服务已启动");
  console.log("==========================================================");
  console.log("");
  console.log(`  HTTP  代理:  http://${httpHost}:${httpPort}`);
  console.log(`  SOCKS5 代理: socks5://${socksHost}:${socksPort}`);
  console.log(`  WebUI 管理:  http://127.0.0.1:${webuiPort}`);
  console.log("");
  console.log("  按 Ctrl+C 停止服务");
  console.log("==========================================================");
  console.log("");
}

// --- Parse upstream URL to UpstreamEntry ---

function parseUpstreamToEntry(url: string, auth?: { username: string; password: string }): UpstreamEntry {
  let protocol: "https" | "http" | "socks5" = "https";
  if (url.startsWith("socks5://")) {
    protocol = "socks5";
  } else if (url.startsWith("http://")) {
    protocol = "http";
  }

  // Extract embedded auth from URL if present
  let entryAuth = auth;
  try {
    const normalizedUrl = url.startsWith("socks5://")
      ? "http://" + url.slice("socks5://".length)
      : url;
    const parsed = new URL(normalizedUrl);
    if (parsed.username && parsed.password && !entryAuth) {
      entryAuth = {
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      };
    }
  } catch {
    // Ignore URL parse errors — validation already handled by ConfigManager
  }

  return {
    name: "default",
    url,
    protocol,
    auth: entryAuth,
  };
}

// --- Main ---

async function main(): Promise<void> {
  // 1. Parse CLI arguments
  const cliArgs = parseCLIArgs(process.argv);

  // 2. Create ConfigManager and load config
  const configManager = new ConfigManager();
  let config;
  try {
    config = configManager.load(cliArgs, process.env as Record<string, string>);
  } catch (err) {
    console.error(`配置加载失败: ${(err as Error).message}`);
    process.exit(1);
  }

  // 3. Validate config
  const validation = configManager.validate(config);

  // Output warnings
  for (const warning of validation.warnings) {
    console.warn(`⚠ ${warning}`);
  }

  // Exit on validation errors
  if (!validation.valid) {
    console.error("配置校验失败:");
    for (const error of validation.errors) {
      console.error(`  ✗ ${error}`);
    }
    process.exit(1);
  }

  // 4. Run CLI command routing
  const cliResult = await runCLI(cliArgs, config);

  // 5. Handle CLI result
  if (cliResult.action === "exit") {
    process.exit(cliResult.code);
  }

  // cliResult.action === "start-servers"

  // --- Create StructuredLogger ---
  const logger = new StructuredLogger({
    level: config.log.level,
    filePath: cliArgs.daemon ? config.daemon?.log_file : undefined,
    retentionHours: config.log.retention_hours,
  });

  // Start log cleanup timer if in daemon mode
  if (cliArgs.daemon) {
    logger.startCleanupTimer(config.log.retention_hours);
  }

  // --- Handle --daemon flag: spawn detached process and exit ---
  if (cliArgs.daemon) {
    const daemonManager = new DaemonManager({
      pidFile: config.daemon?.pid_file ?? "./ai-connect.pid",
      logFile: config.daemon?.log_file ?? "./logs/ai-connect.log",
    });

    try {
      await daemonManager.start(process.argv.slice(2));
      console.log("代理服务已在后台启动");
      console.log(`  PID 文件: ${daemonManager.getPidFile()}`);
      console.log(`  日志文件: ${daemonManager.getLogFile()}`);
      process.exit(0);
    } catch (err) {
      console.error(`守护进程启动失败: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  // --- Handle gateway auto-detection if any upstream URL contains {gateway} placeholder ---
  const needsGateway =
    (config.upstream && config.upstream.includes("{gateway}")) ||
    (config.upstreams && config.upstreams.some((u) => u.url.includes("{gateway}")));

  if (needsGateway) {
    try {
      const gatewayAddr = await detectGateway(logger);

      if (config.upstream && config.upstream.includes("{gateway}")) {
        config.upstream = config.upstream.replace(/\{gateway\}/g, gatewayAddr);
      }

      if (config.upstreams) {
        for (const entry of config.upstreams) {
          if (entry.url.includes("{gateway}")) {
            entry.url = entry.url.replace(/\{gateway\}/g, gatewayAddr);
          }
        }
      }

      logger.info("startup", `Auto-detected gateway: ${gatewayAddr}`, {
        gateway: gatewayAddr,
      });
    } catch (err) {
      console.error(`网关自动检测失败: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  // --- Build upstream entries ---
  let upstreamEntries: UpstreamEntry[] = [];

  if (config.upstreams && config.upstreams.length > 0) {
    // Multi-upstream pool from config
    upstreamEntries = config.upstreams;
  } else if (config.upstream) {
    // Single upstream — wrap as a pool entry
    upstreamEntries = [parseUpstreamToEntry(config.upstream, config.auth)];
  }
  // If neither upstream nor upstreams is set, and no PAC, the pool will be empty
  // (direct-only mode or PAC mode)

  // --- Create core component instances ---
  const routeEngine = new RouteEngine(config.default_action);
  for (const rule of config.rules) {
    routeEngine.addRule(rule);
  }

  const upstreamPool = new UpstreamPool(upstreamEntries);

  // Validate routing rules against upstream pool
  if (upstreamEntries.length > 0) {
    const upstreamNames = upstreamEntries.map((e) => e.name);
    const ruleErrors = routeEngine.validateRules(config.rules, upstreamNames);
    if (ruleErrors.length > 0) {
      console.error("路由规则校验失败:");
      for (const err of ruleErrors) {
        console.error(`  ✗ ${err.field}: ${err.message}`);
      }
      process.exit(1);
    }
  }

  const healthChecker = new HealthChecker(logger);
  const connectionManager = createConnectionManager();
  const connectionStats = createConnectionStats();

  // --- PAC Engine (if configured) ---
  let pacEngine: PACEngine | undefined;
  if (config.pac) {
    pacEngine = new PACEngine({
      logger,
      refreshInterval: config.pac_refresh_interval,
    });
    try {
      await pacEngine.load(config.pac);
    } catch (err) {
      console.error(`PAC 脚本加载失败: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  // --- System Proxy Manager ---
  const systemProxyManager = new SystemProxyManager();

  // --- Create proxy server instances ---
  const httpProxyServer = new HTTPProxyServer({
    routeEngine,
    upstreamPool,
    connectionManager,
    connectionStats,
    logger,
  });

  const socks5ProxyServer = new SOCKS5ProxyServer({
    routeEngine,
    upstreamPool,
    connectionManager,
    connectionStats,
    logger,
  });

  const webuiPort = config.webui?.port ?? 8080;
  const configFilePath = cliArgs.config ?? "./config.yaml";
  const startTime = new Date();

  const webUIServer = new WebUIServer();

  // --- Start servers ---
  try {
    await httpProxyServer.start(config);
  } catch (err) {
    console.error(`HTTP 代理服务启动失败: ${(err as Error).message}`);
    process.exit(1);
  }

  try {
    await socks5ProxyServer.start(config);
  } catch (err) {
    console.error(`SOCKS5 代理服务启动失败: ${(err as Error).message}`);
    // Stop the already-started HTTP server before exiting
    await httpProxyServer.stop();
    process.exit(1);
  }

  // WebUI server — port conflict is non-fatal (proxy continues running)
  try {
    await webUIServer.start(
      config,
      {
        connectionStats,
        upstreamPool,
        routeEngine,
        configManager,
        logger,
        systemProxyManager,
        connectionManager,
        startTime,
      },
      configFilePath,
    );
  } catch (err) {
    logger.error("webui_start_error", `WebUI 服务启动失败: ${(err as Error).message}`);
    // Non-fatal — proxy service continues
  }

  // --- Start health checker if enabled ---
  if (config.health_check?.enabled && upstreamEntries.length > 0) {
    healthChecker.start(upstreamPool, {
      enabled: config.health_check.enabled,
      interval: config.health_check.interval,
      timeout: config.health_check.timeout,
    });
  }

  // --- Apply system proxy if --system-proxy flag ---
  if (cliArgs.systemProxy) {
    if (systemProxyManager.isSupported()) {
      try {
        const bypass = config.system_proxy?.bypass ?? ["localhost", "127.0.0.1"];
        await systemProxyManager.applyProxy(
          {
            httpPort: config.listen.http.port,
            socksPort: config.listen.socks5.port,
            bypass,
          },
          config.rules,
        );
        logger.info("system_proxy", "系统代理已自动配置");
      } catch (err) {
        logger.warn("system_proxy", `系统代理配置失败: ${(err as Error).message}`);
      }
    } else {
      logger.warn("system_proxy", "系统代理配置仅支持 macOS 平台，已跳过");
    }
  }

  // --- Register graceful shutdown ---
  const gracefulShutdown = new GracefulShutdown({
    connectionManager,
    logger,
    systemProxyManager: cliArgs.systemProxy ? systemProxyManager : undefined,
    pidFilePath: config.daemon?.pid_file,
  });

  gracefulShutdown.register([httpProxyServer, socks5ProxyServer, webUIServer]);

  // --- Output startup banner ---
  printBanner(
    config.listen.http.host,
    config.listen.http.port,
    config.listen.socks5.host,
    config.listen.socks5.port,
    webuiPort,
  );
}

// --- Run ---
main().catch((err) => {
  console.error(`启动失败: ${(err as Error).message}`);
  process.exit(1);
});
