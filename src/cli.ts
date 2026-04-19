// ============================================================================
// AI-Connect - CLI Command Handler
// Implements CLI command routing and subcommand handlers
// ============================================================================

import type { CLIArgs, AppConfig } from "./types.ts";
import { ConfigManager } from "./config.ts";

// --- CLI Result Types ---

/**
 * Result of CLI command execution.
 * - "start-servers": main entry point should start proxy servers
 * - "exit": command completed, process should exit with given code
 */
export type CLIResult =
  | { action: "start-servers" }
  | { action: "exit"; code: number };

// --- Help Text ---

const HELP_TEXT = `
ai-connect - 本地代理转换工具

Usage: ai-connect [command] [options]

Commands:
  (default)       启动代理服务
  stop            停止后台运行的代理服务
  status          查看代理服务运行状态
  guide           输出应用程序代理配置指引
  proxy on        配置 macOS 系统代理
  proxy off       还原 macOS 系统代理
  config check    校验并格式化输出配置文件

Options:
  --config <path>       指定配置文件路径 (默认: ./config.yaml)
  --port <number>       HTTP 代理端口 (默认: 1080)
  --socks-port <number> SOCKS5 代理端口 (默认: 1081)
  --upstream <url>      上游代理地址
  --daemon              以守护进程模式运行
  --system-proxy        启动时自动配置系统代理
  --log-level <level>   日志级别 (默认: info)
  --help                显示帮助信息

Examples:
  ai-connect                              启动代理服务（前台模式）
  ai-connect --daemon                     以守护进程模式启动
  ai-connect --upstream https://proxy:8443 指定上游代理地址
  ai-connect stop                         停止后台代理服务
  ai-connect status                       查看运行状态
  ai-connect guide                        输出代理配置指引
  ai-connect proxy on                     配置 macOS 系统代理
  ai-connect proxy off                    还原 macOS 系统代理
  ai-connect config check                 校验配置文件
`.trim();

// --- Guide Output ---

function generateGuideOutput(config: AppConfig): string {
  const httpHost = config.listen.http.host;
  const httpPort = config.listen.http.port;
  const socksHost = config.listen.socks5.host;
  const socksPort = config.listen.socks5.port;

  const httpAddr = `${httpHost}:${httpPort}`;
  const socksAddr = `${socksHost}:${socksPort}`;

  const lines: string[] = [
    "==========================================================",
    "  AI-Connect 代理配置指引",
    "==========================================================",
    "",
    "当前代理地址:",
    `  HTTP  代理: http://${httpAddr}`,
    `  SOCKS5 代理: socks5://${socksAddr}`,
    "",
    "----------------------------------------------------------",
    "1. Git CLI 配置",
    "----------------------------------------------------------",
    "",
    "  设置代理:",
    `    git config --global http.proxy http://${httpAddr}`,
    `    git config --global https.proxy http://${httpAddr}`,
    "",
    "  取消代理:",
    "    git config --global --unset http.proxy",
    "    git config --global --unset https.proxy",
    "",
    "----------------------------------------------------------",
    "2. VS Code 配置 (settings.json)",
    "----------------------------------------------------------",
    "",
    "  添加到 VS Code 的 settings.json:",
    "",
    "  {",
    `    "http.proxy": "http://${httpAddr}",`,
    '    "http.proxyStrictSSL": false',
    "  }",
    "",
    "----------------------------------------------------------",
    "3. 环境变量配置",
    "----------------------------------------------------------",
    "",
    "  Bash / Zsh:",
    `    export HTTP_PROXY=http://${httpAddr}`,
    `    export HTTPS_PROXY=http://${httpAddr}`,
    `    export ALL_PROXY=socks5://${socksAddr}`,
    "",
    "  取消环境变量:",
    "    unset HTTP_PROXY HTTPS_PROXY ALL_PROXY",
    "",
    "----------------------------------------------------------",
    "4. 浏览器代理配置",
    "----------------------------------------------------------",
    "",
    "  Chrome:",
    "    Chrome 使用系统代理设置。运行 `ai-connect proxy on` 配置系统代理，",
    "    或在启动时添加参数:",
    `    open -a "Google Chrome" --args --proxy-server="http://${httpAddr}"`,
    "",
    "  Safari:",
    "    Safari 使用 macOS 系统代理设置。",
    "    运行 `ai-connect proxy on` 自动配置系统代理。",
    "",
    "  Firefox:",
    "    打开 设置 → 常规 → 网络设置 → 设置...",
    "    选择 \"手动代理配置\":",
    `    HTTP 代理: ${httpHost}  端口: ${httpPort}`,
    `    SOCKS 主机: ${socksHost}  端口: ${socksPort}`,
    "    勾选 \"为所有协议使用相同代理\"",
    "",
    "==========================================================",
  ];

  return lines.join("\n");
}

// --- Stop Command ---

async function handleStop(config: AppConfig): Promise<CLIResult> {
  const pidFile = config.daemon?.pid_file ?? "./ai-connect.pid";

  try {
    const file = Bun.file(pidFile);
    if (!(await file.exists())) {
      console.error("代理服务未在运行 (PID 文件不存在)");
      return { action: "exit", code: 1 };
    }

    const pidStr = (await file.text()).trim();
    const pid = parseInt(pidStr, 10);

    if (isNaN(pid)) {
      console.error(`PID 文件内容无效: ${pidStr}`);
      return { action: "exit", code: 1 };
    }

    try {
      process.kill(pid, "SIGTERM");
      console.log(`已发送停止信号到进程 ${pid}`);
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === "ESRCH") {
        console.error(`进程 ${pid} 不存在，清理 PID 文件`);
        try {
          const { unlinkSync } = await import("node:fs");
          unlinkSync(pidFile);
        } catch {
          // Ignore cleanup errors
        }
      } else {
        console.error(`无法停止进程 ${pid}: ${error.message}`);
      }
      return { action: "exit", code: 1 };
    }

    return { action: "exit", code: 0 };
  } catch (err) {
    console.error(`读取 PID 文件失败: ${(err as Error).message}`);
    return { action: "exit", code: 1 };
  }
}

// --- Status Command ---

async function handleStatus(config: AppConfig): Promise<CLIResult> {
  const pidFile = config.daemon?.pid_file ?? "./ai-connect.pid";

  try {
    const file = Bun.file(pidFile);
    if (!(await file.exists())) {
      console.log("状态: 已停止");
      console.log("代理服务未在运行");
      return { action: "exit", code: 0 };
    }

    const pidStr = (await file.text()).trim();
    const pid = parseInt(pidStr, 10);

    if (isNaN(pid)) {
      console.log("状态: 未知");
      console.log(`PID 文件内容无效: ${pidStr}`);
      return { action: "exit", code: 1 };
    }

    // Check if process is alive
    let running = false;
    try {
      process.kill(pid, 0); // Signal 0 checks existence without killing
      running = true;
    } catch {
      running = false;
    }

    if (!running) {
      console.log("状态: 已停止");
      console.log(`进程 ${pid} 已不存在`);
      return { action: "exit", code: 0 };
    }

    // Process is running — output status info
    console.log("状态: 运行中");
    console.log(`PID: ${pid}`);
    console.log(`HTTP  代理: ${config.listen.http.host}:${config.listen.http.port}`);
    console.log(`SOCKS5 代理: ${config.listen.socks5.host}:${config.listen.socks5.port}`);

    // Calculate uptime from PID file modification time
    try {
      const stat = await file.stat();
      if (stat) {
        const uptimeMs = Date.now() - stat.mtime.getTime();
        const uptimeSec = Math.floor(uptimeMs / 1000);
        console.log(`运行时长: ${formatUptime(uptimeSec)}`);
      }
    } catch {
      // Ignore stat errors
    }

    // Output upstream statuses if upstreams are configured
    if (config.upstreams && config.upstreams.length > 0) {
      console.log("");
      console.log("上游代理状态:");
      for (const upstream of config.upstreams) {
        // At CLI level we can only show configured upstreams;
        // actual health status requires querying the running process
        console.log(`  ${upstream.name}: ${upstream.url} (状态需通过 WebUI 查看)`);
      }
    }

    return { action: "exit", code: 0 };
  } catch (err) {
    console.error(`读取状态失败: ${(err as Error).message}`);
    return { action: "exit", code: 1 };
  }
}

// --- Uptime Formatting ---

function formatUptime(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}秒`;
  }
  if (seconds < 3600) {
    const min = Math.floor(seconds / 60);
    const sec = seconds % 60;
    return `${min}分${sec}秒`;
  }
  const hours = Math.floor(seconds / 3600);
  const min = Math.floor((seconds % 3600) / 60);
  return `${hours}小时${min}分`;
}

// --- Guide Command ---

function handleGuide(config: AppConfig): CLIResult {
  console.log(generateGuideOutput(config));
  return { action: "exit", code: 0 };
}

// --- Proxy On/Off Commands ---

async function handleProxyOn(config: AppConfig): Promise<CLIResult> {
  // Delegate to SystemProxyManager (implemented in task 13.1)
  try {
    const mod = await loadSystemProxyManager();
    if (!mod) {
      console.error("SystemProxyManager 模块尚未实现");
      return { action: "exit", code: 1 };
    }

    const manager = new mod.SystemProxyManager();

    if (!manager.isSupported()) {
      console.error("系统代理配置仅支持 macOS 平台");
      return { action: "exit", code: 1 };
    }

    const bypass = config.system_proxy?.bypass ?? ["localhost", "127.0.0.1"];

    // Auto-merge direct routing rule domains into bypass list
    const directDomains = config.rules
      .filter((r) => r.action === "direct")
      .map((r) => r.match);
    const bypassSet = new Set([...bypass, ...directDomains]);
    const mergedBypass = Array.from(bypassSet);

    await manager.saveSnapshot();
    await manager.applyProxy({
      httpPort: config.listen.http.port,
      socksPort: config.listen.socks5.port,
      bypass: mergedBypass,
    });

    console.log("系统代理已配置");
    return { action: "exit", code: 0 };
  } catch (err) {
    console.error(`配置系统代理失败: ${(err as Error).message}`);
    return { action: "exit", code: 1 };
  }
}

async function handleProxyOff(_config: AppConfig): Promise<CLIResult> {
  // Delegate to SystemProxyManager (implemented in task 13.1)
  try {
    const mod = await loadSystemProxyManager();
    if (!mod) {
      console.error("SystemProxyManager 模块尚未实现");
      return { action: "exit", code: 1 };
    }

    const manager = new mod.SystemProxyManager();

    if (!manager.isSupported()) {
      console.error("系统代理配置仅支持 macOS 平台");
      return { action: "exit", code: 1 };
    }

    await manager.restoreSnapshot();
    console.log("系统代理已还原");
    return { action: "exit", code: 0 };
  } catch (err) {
    console.error(`还原系统代理失败: ${(err as Error).message}`);
    return { action: "exit", code: 1 };
  }
}

// --- Dynamic Module Loader ---

/**
 * Dynamically load SystemProxyManager module.
 * Returns null if the module doesn't exist yet (task 13.1).
 */
async function loadSystemProxyManager(): Promise<{
  SystemProxyManager: new () => {
    isSupported(): boolean;
    saveSnapshot(): Promise<void>;
    applyProxy(config: { httpPort: number; socksPort: number; bypass: string[] }): Promise<void>;
    restoreSnapshot(): Promise<void>;
  };
} | null> {
  try {
    // Use a variable to prevent TypeScript from statically analyzing the import path
    const modulePath = "./system-proxy-manager.ts";
    return await import(/* @vite-ignore */ modulePath);
  } catch {
    return null;
  }
}

// --- Config Check Command ---

function handleConfigCheck(cliArgs: CLIArgs): CLIResult {
  const configManager = new ConfigManager();

  try {
    const config = configManager.load(cliArgs, process.env as Record<string, string>);
    const validation = configManager.validate(config);

    // Output warnings
    for (const warning of validation.warnings) {
      console.warn(`⚠ ${warning}`);
    }

    // Output errors
    if (!validation.valid) {
      console.error("配置校验失败:");
      for (const error of validation.errors) {
        console.error(`  ✗ ${error}`);
      }
      return { action: "exit", code: 1 };
    }

    // Output formatted config
    console.log("配置校验通过 ✓");
    console.log("");
    console.log(configManager.formatOutput(config));

    return { action: "exit", code: 0 };
  } catch (err) {
    console.error(`配置加载失败: ${(err as Error).message}`);
    return { action: "exit", code: 1 };
  }
}

// --- Help Command ---

function handleHelp(): CLIResult {
  console.log(HELP_TEXT);
  return { action: "exit", code: 0 };
}

// --- Main CLI Router ---

/**
 * Route CLI commands to appropriate handlers.
 * Returns a CLIResult indicating what the main entry point should do next.
 */
export async function runCLI(cliArgs: CLIArgs, config: AppConfig): Promise<CLIResult> {
  // --help flag takes priority
  if (cliArgs.help) {
    return handleHelp();
  }

  // Route based on command
  switch (cliArgs.command) {
    case "stop":
      return handleStop(config);

    case "status":
      return handleStatus(config);

    case "guide":
      return handleGuide(config);

    case "proxy":
      if (cliArgs.subcommand === "on") {
        return handleProxyOn(config);
      }
      if (cliArgs.subcommand === "off") {
        return handleProxyOff(config);
      }
      // No valid subcommand for proxy
      console.error("用法: ai-connect proxy <on|off>");
      return { action: "exit", code: 1 };

    case "config":
      if (cliArgs.subcommand === "check") {
        return handleConfigCheck(cliArgs);
      }
      // No valid subcommand for config
      console.error("用法: ai-connect config check");
      return { action: "exit", code: 1 };

    case undefined:
      // Default command: signal to start servers
      return { action: "start-servers" };

    default:
      console.error(`未知命令: ${cliArgs.command}`);
      console.log("运行 ai-connect --help 查看可用命令");
      return { action: "exit", code: 1 };
  }
}

// --- Exported for testing ---

export { generateGuideOutput, formatUptime, HELP_TEXT };
