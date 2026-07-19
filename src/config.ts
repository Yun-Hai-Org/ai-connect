// ============================================================================
// AI-Connect - Configuration Manager
// Implements config loading, merging, validation, and formatted output
// ============================================================================

import { existsSync, readFileSync as fsReadFileSync } from "node:fs";
import { parse as yamlParse } from "yaml";
import type {
  AppConfig,
  CLIArgs,
  UpstreamEntry,
  ValidationResult,
} from "./types.ts";

function parseYaml(text: string): unknown {
  const bunYaml = (
    Bun as unknown as { YAML?: { parse?: (s: string) => unknown } }
  ).YAML;
  if (bunYaml?.parse) {
    return bunYaml.parse(text);
  }
  return yamlParse(text);
}

// --- Known config keys for unknown key detection ---

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "listen",
  "upstream",
  "upstreams",
  "pac",
  "pac_refresh_interval",
  "auth",
  "rules",
  "default_action",
  "daemon",
  "log",
  "system_proxy",
  "health_check",
  "webui",
]);

// --- Default configuration ---

function getDefaultConfig(): AppConfig {
  return {
    listen: {
      http: { host: "127.0.0.1", port: 1080 },
      socks5: { host: "127.0.0.1", port: 1081 },
    },
    rules: [],
    default_action: "proxy",
    daemon: {
      log_file: "./logs/ai-connect.log",
      pid_file: "./ai-connect.pid",
    },
    log: {
      level: "info",
      retention_hours: 2,
    },
  };
}

// --- CLI Argument Parsing ---

export function parseCLIArgs(argv: string[]): CLIArgs {
  const args: CLIArgs = {};
  // Skip the first two entries (bun executable and script path)
  const rawArgs = argv.slice(2);

  let i = 0;

  // Check for subcommands first
  if (rawArgs.length > 0 && !rawArgs[0].startsWith("-")) {
    const first = rawArgs[0];
    if (first === "stop" || first === "status" || first === "guide") {
      args.command = first;
      i = 1;
    } else if (first === "proxy") {
      args.command = "proxy";
      if (rawArgs.length > 1 && (rawArgs[1] === "on" || rawArgs[1] === "off")) {
        args.subcommand = rawArgs[1];
        i = 2;
      } else {
        i = 1;
      }
    } else if (first === "config") {
      args.command = "config";
      if (rawArgs.length > 1 && rawArgs[1] === "check") {
        args.subcommand = "check";
        i = 2;
      } else {
        i = 1;
      }
    }
  }

  // Parse flags and options
  while (i < rawArgs.length) {
    const arg = rawArgs[i];

    switch (arg) {
      case "--config":
        i++;
        if (i < rawArgs.length) {
          args.config = rawArgs[i];
        }
        break;
      case "--port":
        i++;
        if (i < rawArgs.length) {
          const port = parseInt(rawArgs[i], 10);
          if (!isNaN(port)) {
            args.port = port;
          }
        }
        break;
      case "--socks-port":
        i++;
        if (i < rawArgs.length) {
          const port = parseInt(rawArgs[i], 10);
          if (!isNaN(port)) {
            args.socksPort = port;
          }
        }
        break;
      case "--upstream":
        i++;
        if (i < rawArgs.length) {
          args.upstream = rawArgs[i];
        }
        break;
      case "--daemon":
        args.daemon = true;
        break;
      case "--system-proxy":
        args.systemProxy = true;
        break;
      case "--log-level":
        i++;
        if (i < rawArgs.length) {
          const level = rawArgs[i];
          if (level === "info" || level === "warn" || level === "error") {
            args.logLevel = level;
          }
        }
        break;
      case "--help":
        args.help = true;
        break;
    }

    i++;
  }

  return args;
}

// --- Config File Loading ---

function loadConfigFile(filePath: string): {
  data: Record<string, unknown>;
  warnings: string[];
} {
  const warnings: string[] = [];

  if (!existsSync(filePath)) {
    return { data: {}, warnings };
  }

  const text = fsReadFileSync(filePath, "utf-8");
  if (!text.trim()) {
    return { data: {}, warnings };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (e) {
    throw new Error(
      `Config file parse error: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  if (parsed === null || parsed === undefined || typeof parsed !== "object") {
    return { data: {}, warnings };
  }

  const data = parsed as Record<string, unknown>;

  // Check for unknown keys
  for (const key of Object.keys(data)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      warnings.push(`Unknown config key: "${key}"`);
    }
  }

  return { data, warnings };
}

// --- URL Parsing Helpers ---

const VALID_UPSTREAM_SCHEMES = ["https:", "http:", "socks5:"];

function parseUpstreamUrl(url: string): {
  protocol: "https" | "http" | "socks5";
  host: string;
  port: number;
  auth?: { username: string; password: string };
} | null {
  // Handle socks5:// scheme - URL constructor doesn't support it natively
  let normalizedUrl = url;
  let isSocks5 = false;
  if (url.startsWith("socks5://")) {
    normalizedUrl = "http://" + url.slice("socks5://".length);
    isSocks5 = true;
  }

  try {
    const parsed = new URL(normalizedUrl);
    const scheme = isSocks5 ? "socks5:" : parsed.protocol;

    if (!VALID_UPSTREAM_SCHEMES.includes(scheme)) {
      return null;
    }

    const protocol = scheme.replace(":", "") as "https" | "http" | "socks5";
    const host = parsed.hostname;
    const port = parsed.port
      ? parseInt(parsed.port, 10)
      : getDefaultPort(protocol);

    const result: ReturnType<typeof parseUpstreamUrl> = {
      protocol,
      host,
      port,
    };

    if (parsed.username && parsed.password) {
      result.auth = {
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      };
    }

    return result;
  } catch {
    return null;
  }
}

function getDefaultPort(protocol: "https" | "http" | "socks5"): number {
  switch (protocol) {
    case "https":
      return 443;
    case "http":
      return 80;
    case "socks5":
      return 1080;
  }
}

function isValidUpstreamUrl(url: string): boolean {
  if (url === "auto") return true;
  if (url.includes("{gateway}")) return true;
  return parseUpstreamUrl(url) !== null;
}

// --- Config Merging ---

function mergeFileConfig(
  defaults: AppConfig,
  fileData: Record<string, unknown>,
): AppConfig {
  const config = { ...defaults };

  // listen
  if (fileData.listen && typeof fileData.listen === "object") {
    const listen = fileData.listen as Record<string, unknown>;
    if (listen.http && typeof listen.http === "object") {
      const http = listen.http as Record<string, unknown>;
      if (typeof http.host === "string") config.listen.http.host = http.host;
      if (typeof http.port === "number") config.listen.http.port = http.port;
    }
    if (listen.socks5 && typeof listen.socks5 === "object") {
      const socks5 = listen.socks5 as Record<string, unknown>;
      if (typeof socks5.host === "string")
        config.listen.socks5.host = socks5.host;
      if (typeof socks5.port === "number")
        config.listen.socks5.port = socks5.port;
    }
  }

  // upstream (single)
  if (typeof fileData.upstream === "string") {
    config.upstream = fileData.upstream;
  }

  // upstreams (pool)
  if (Array.isArray(fileData.upstreams)) {
    config.upstreams = (fileData.upstreams as unknown[]).map(
      parseUpstreamEntry,
    );
  }

  // pac
  if (typeof fileData.pac === "string") {
    config.pac = fileData.pac;
  }

  // pac_refresh_interval
  if (typeof fileData.pac_refresh_interval === "number") {
    config.pac_refresh_interval = fileData.pac_refresh_interval;
  }

  // auth
  if (fileData.auth && typeof fileData.auth === "object") {
    const auth = fileData.auth as Record<string, unknown>;
    if (
      typeof auth.username === "string" &&
      typeof auth.password === "string"
    ) {
      config.auth = { username: auth.username, password: auth.password };
    }
  }

  // rules
  if (Array.isArray(fileData.rules)) {
    config.rules = (fileData.rules as unknown[]).map(parseRoutingRule);
  }

  // default_action
  if (typeof fileData.default_action === "string") {
    const action = fileData.default_action;
    if (action === "proxy" || action === "direct" || action === "reject") {
      config.default_action = action;
    }
  }

  // daemon
  if (fileData.daemon && typeof fileData.daemon === "object") {
    const daemon = fileData.daemon as Record<string, unknown>;
    config.daemon = {
      log_file:
        typeof daemon.log_file === "string"
          ? daemon.log_file
          : config.daemon!.log_file,
      pid_file:
        typeof daemon.pid_file === "string"
          ? daemon.pid_file
          : config.daemon!.pid_file,
    };
  }

  // log
  if (fileData.log && typeof fileData.log === "object") {
    const log = fileData.log as Record<string, unknown>;
    if (
      typeof log.level === "string" &&
      (log.level === "info" || log.level === "warn" || log.level === "error")
    ) {
      config.log.level = log.level;
    }
    if (typeof log.retention_hours === "number") {
      config.log.retention_hours = log.retention_hours;
    }
  }

  // system_proxy
  if (fileData.system_proxy && typeof fileData.system_proxy === "object") {
    const sp = fileData.system_proxy as Record<string, unknown>;
    config.system_proxy = {
      bypass: Array.isArray(sp.bypass) ? (sp.bypass as string[]) : [],
    };
  }

  // health_check
  if (fileData.health_check && typeof fileData.health_check === "object") {
    const hc = fileData.health_check as Record<string, unknown>;
    config.health_check = {
      enabled: typeof hc.enabled === "boolean" ? hc.enabled : true,
      interval: typeof hc.interval === "number" ? hc.interval : 60,
      timeout: typeof hc.timeout === "number" ? hc.timeout : 5,
    };
  }

  // webui
  if (fileData.webui && typeof fileData.webui === "object") {
    const webui = fileData.webui as Record<string, unknown>;
    config.webui = {
      port: typeof webui.port === "number" ? webui.port : 8080,
    };
  }

  return config;
}

function parseUpstreamEntry(raw: unknown): UpstreamEntry {
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name : "";
  const url = typeof obj.url === "string" ? obj.url : "";

  // Auto-parse protocol from URL scheme
  const parsed = parseUpstreamUrl(url);
  const protocol = parsed?.protocol ?? "https";

  // Auth can come from the entry or be embedded in URL
  let auth: { username: string; password: string } | undefined;
  if (obj.auth && typeof obj.auth === "object") {
    const a = obj.auth as Record<string, unknown>;
    if (typeof a.username === "string" && typeof a.password === "string") {
      auth = { username: a.username, password: a.password };
    }
  } else if (parsed?.auth) {
    auth = parsed.auth;
  }

  return { name, url, protocol, auth };
}

function parseRoutingRule(raw: unknown): {
  name?: string;
  match: string;
  action: "proxy" | "direct" | "reject";
  upstream?: string;
  fallback?: string[];
} {
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name : undefined;
  const match = typeof obj.match === "string" ? obj.match : "";
  let action: "proxy" | "direct" | "reject" = "proxy";
  if (
    typeof obj.action === "string" &&
    (obj.action === "proxy" ||
      obj.action === "direct" ||
      obj.action === "reject")
  ) {
    action = obj.action;
  }
  const upstream = typeof obj.upstream === "string" ? obj.upstream : undefined;
  const fallback = Array.isArray(obj.fallback)
    ? (obj.fallback as string[])
    : undefined;

  return { name, match, action, upstream, fallback };
}

// --- Apply CLI args and env vars on top of config ---

function applyCLIAndEnv(
  config: AppConfig,
  cliArgs: CLIArgs,
  env: Record<string, string>,
): AppConfig {
  const result = { ...config };

  // Environment variable: UPSTREAM_PROXY (lower priority than CLI)
  if (env.UPSTREAM_PROXY) {
    result.upstream = env.UPSTREAM_PROXY;
  }

  // CLI args override everything
  if (cliArgs.port !== undefined) {
    result.listen = {
      ...result.listen,
      http: { ...result.listen.http, port: cliArgs.port },
    };
  }

  if (cliArgs.socksPort !== undefined) {
    result.listen = {
      ...result.listen,
      socks5: { ...result.listen.socks5, port: cliArgs.socksPort },
    };
  }

  if (cliArgs.upstream !== undefined) {
    result.upstream = cliArgs.upstream;
  }

  if (cliArgs.daemon !== undefined) {
    // daemon flag doesn't change config structure, it's handled at CLI level
    // but we ensure daemon config exists
    if (!result.daemon) {
      result.daemon = {
        log_file: "./logs/ai-connect.log",
        pid_file: "./ai-connect.pid",
      };
    }
  }

  if (cliArgs.logLevel !== undefined) {
    result.log = { ...result.log, level: cliArgs.logLevel };
  }

  return result;
}

// --- Validation ---

function validatePort(port: number, fieldName: string, errors: string[]): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`${fieldName}: port must be between 1 and 65535, got ${port}`);
  }
}

function validateLoopbackAddress(
  host: string,
  fieldName: string,
  errors: string[],
): void {
  if (host !== "127.0.0.1") {
    errors.push(
      `${fieldName}: listen address must be 127.0.0.1 (loopback only), got "${host}"`,
    );
  }
}

function validateConfig(config: AppConfig): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Validate listen ports
  validatePort(config.listen.http.port, "listen.http.port", errors);
  validatePort(config.listen.socks5.port, "listen.socks5.port", errors);

  // Validate loopback addresses
  validateLoopbackAddress(config.listen.http.host, "listen.http.host", errors);
  validateLoopbackAddress(
    config.listen.socks5.host,
    "listen.socks5.host",
    errors,
  );

  // Validate webui port and address if configured
  if (config.webui) {
    validatePort(config.webui.port, "webui.port", errors);
  }

  // Validate mutual exclusivity of upstream/upstreams/pac
  const upstreamSources = [
    config.upstream !== undefined,
    config.upstreams !== undefined && config.upstreams.length > 0,
    config.pac !== undefined,
  ].filter(Boolean).length;

  if (upstreamSources > 1) {
    errors.push(
      "Only one of 'upstream', 'upstreams', or 'pac' can be configured at a time",
    );
  }

  // Validate single upstream URL
  if (config.upstream !== undefined && config.upstream !== "auto") {
    if (!isValidUpstreamUrl(config.upstream)) {
      errors.push(
        `upstream: invalid URL format "${config.upstream}". Supported schemes: https://, http://, socks5://`,
      );
    }
  }

  // Validate upstream pool
  if (config.upstreams && config.upstreams.length > 0) {
    const names = new Set<string>();
    for (const entry of config.upstreams) {
      // Check name uniqueness
      if (!entry.name) {
        errors.push("upstreams: each entry must have a non-empty 'name'");
      } else if (names.has(entry.name)) {
        errors.push(`upstreams: duplicate upstream name "${entry.name}"`);
      } else {
        names.add(entry.name);
      }

      // Check URL validity
      if (!isValidUpstreamUrl(entry.url)) {
        errors.push(
          `upstreams.${entry.name || "?"}: invalid URL format "${entry.url}". Supported schemes: https://, http://, socks5://`,
        );
      }
    }
  }

  // Validate PAC URL
  if (config.pac !== undefined) {
    try {
      const pacUrl = new URL(config.pac);
      if (pacUrl.protocol !== "http:" && pacUrl.protocol !== "https:") {
        errors.push(
          `pac: URL must use http:// or https:// scheme, got "${config.pac}"`,
        );
      }
    } catch {
      errors.push(`pac: invalid URL format "${config.pac}"`);
    }
  }

  // Validate PAC refresh interval
  if (config.pac_refresh_interval !== undefined) {
    if (
      !Number.isInteger(config.pac_refresh_interval) ||
      config.pac_refresh_interval < 1
    ) {
      errors.push(
        `pac_refresh_interval: must be a positive integer, got ${config.pac_refresh_interval}`,
      );
    }
  }

  // Validate routing rules
  for (let i = 0; i < config.rules.length; i++) {
    const rule = config.rules[i];
    if (!rule.match) {
      errors.push(`rules[${i}]: 'match' pattern is required`);
    }
    if (!["proxy", "direct", "reject"].includes(rule.action)) {
      errors.push(`rules[${i}]: 'action' must be one of proxy, direct, reject`);
    }
  }

  // Validate default_action
  if (!["proxy", "direct", "reject"].includes(config.default_action)) {
    errors.push(`default_action: must be one of proxy, direct, reject`);
  }

  // Validate log level
  if (!["info", "warn", "error"].includes(config.log.level)) {
    errors.push(`log.level: must be one of info, warn, error`);
  }

  // Validate log retention
  if (
    config.log.retention_hours !== undefined &&
    config.log.retention_hours < 0
  ) {
    errors.push(`log.retention_hours: must be non-negative`);
  }

  // Validate health check config
  if (config.health_check) {
    if (config.health_check.interval < 1) {
      errors.push(`health_check.interval: must be at least 1 second`);
    }
    if (config.health_check.timeout < 1) {
      errors.push(`health_check.timeout: must be at least 1 second`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

// --- YAML Formatted Output ---

function formatYamlValue(value: unknown, indent: number): string {
  const prefix = "  ".repeat(indent);

  if (value === null || value === undefined) {
    return "null";
  }

  if (typeof value === "string") {
    // Quote strings that contain special characters
    if (
      value === "" ||
      value.includes(":") ||
      value.includes("#") ||
      value.includes("*") ||
      value.includes("@") ||
      value.includes("{") ||
      value.includes("}") ||
      value.includes("[") ||
      value.includes("]") ||
      value.includes(",") ||
      value.includes("&") ||
      value.includes("!") ||
      value.includes("|") ||
      value.includes(">") ||
      value.includes("'") ||
      value.includes('"') ||
      value.includes("%") ||
      value.startsWith(" ") ||
      value.endsWith(" ") ||
      value === "true" ||
      value === "false" ||
      value === "null" ||
      /^\d+$/.test(value)
    ) {
      return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    }
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "[]";
    }

    // Check if all items are simple (strings, numbers, booleans)
    const allSimple = value.every(
      (item) =>
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean",
    );

    if (allSimple) {
      const lines: string[] = [];
      for (const item of value) {
        lines.push(`${prefix}- ${formatYamlValue(item, indent + 1)}`);
      }
      return "\n" + lines.join("\n");
    }

    // Complex array items (objects)
    const lines: string[] = [];
    for (const item of value) {
      if (typeof item === "object" && item !== null) {
        const entries = Object.entries(item as Record<string, unknown>);
        if (entries.length > 0) {
          const [firstKey, firstVal] = entries[0];
          const firstValStr = formatYamlValue(firstVal, indent + 2);
          if (firstValStr.startsWith("\n")) {
            lines.push(`${prefix}- ${firstKey}:${firstValStr}`);
          } else {
            lines.push(`${prefix}- ${firstKey}: ${firstValStr}`);
          }
          for (let i = 1; i < entries.length; i++) {
            const [key, val] = entries[i];
            const valStr = formatYamlValue(val, indent + 2);
            if (valStr.startsWith("\n")) {
              lines.push(`${prefix}  ${key}:${valStr}`);
            } else {
              lines.push(`${prefix}  ${key}: ${valStr}`);
            }
          }
        }
      } else {
        lines.push(`${prefix}- ${formatYamlValue(item, indent + 1)}`);
      }
    }
    return "\n" + lines.join("\n");
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return "{}";
    }

    const lines: string[] = [];
    for (const [key, val] of entries) {
      if (val === undefined) continue;
      const valStr = formatYamlValue(val, indent + 1);
      if (valStr.startsWith("\n")) {
        lines.push(`${prefix}${key}:${valStr}`);
      } else {
        lines.push(`${prefix}${key}: ${valStr}`);
      }
    }
    return "\n" + lines.join("\n");
  }

  return String(value);
}

function formatOutput(config: AppConfig): string {
  // Build a clean object for output, omitting undefined fields
  const output: Record<string, unknown> = {};

  output.listen = config.listen;

  if (config.upstream !== undefined) {
    output.upstream = config.upstream;
  }

  if (config.upstreams !== undefined && config.upstreams.length > 0) {
    output.upstreams = config.upstreams.map((u) => {
      const entry: Record<string, unknown> = {
        name: u.name,
        url: u.url,
      };
      if (u.auth) {
        entry.auth = u.auth;
      }
      return entry;
    });
  }

  if (config.pac !== undefined) {
    output.pac = config.pac;
  }

  if (config.pac_refresh_interval !== undefined) {
    output.pac_refresh_interval = config.pac_refresh_interval;
  }

  if (config.auth) {
    output.auth = config.auth;
  }

  if (config.rules.length > 0) {
    output.rules = config.rules.map((r) => {
      const rule: Record<string, unknown> = {};
      if (r.name) rule.name = r.name;
      rule.match = r.match;
      rule.action = r.action;
      if (r.upstream) rule.upstream = r.upstream;
      if (r.fallback && r.fallback.length > 0) rule.fallback = r.fallback;
      return rule;
    });
  } else {
    output.rules = [];
  }

  output.default_action = config.default_action;

  if (config.daemon) {
    output.daemon = config.daemon;
  }

  output.log = config.log;

  if (config.system_proxy) {
    output.system_proxy = config.system_proxy;
  }

  if (config.health_check) {
    output.health_check = config.health_check;
  }

  if (config.webui) {
    output.webui = config.webui;
  }

  // Format as YAML
  const lines: string[] = [];
  for (const [key, val] of Object.entries(output)) {
    if (val === undefined) continue;
    const valStr = formatYamlValue(val, 1);
    if (valStr.startsWith("\n")) {
      lines.push(`${key}:${valStr}`);
    } else {
      lines.push(`${key}: ${valStr}`);
    }
  }

  return lines.join("\n") + "\n";
}

// --- ConfigManager Class ---

export class ConfigManager {
  private configWarnings: string[] = [];

  /**
   * Load configuration from config file, environment variables, and CLI arguments.
   * Priority: CLI args > env vars > config file > defaults
   */
  load(cliArgs: CLIArgs, env: Record<string, string> = {}): AppConfig {
    this.configWarnings = [];

    // Start with defaults
    const defaults = getDefaultConfig();

    // Determine config file path
    const configPath = cliArgs.config ?? "./config.yaml";

    // Load config file
    let fileData: Record<string, unknown> = {};
    try {
      const result = loadConfigFile(configPath);
      fileData = result.data;
      this.configWarnings.push(...result.warnings);
    } catch (e) {
      // If a custom config path was specified and doesn't exist or fails, throw
      if (cliArgs.config) {
        throw e;
      }
      // For default path, silently continue if file doesn't exist
      // but re-throw parse errors
      if (
        e instanceof Error &&
        e.message.startsWith("Config file parse error")
      ) {
        throw e;
      }
    }

    // Merge: defaults <- file config
    const fileConfig = mergeFileConfig(defaults, fileData);

    // Apply env vars and CLI args on top
    const finalConfig = applyCLIAndEnv(fileConfig, cliArgs, env);

    // Auto-parse protocol for single upstream
    if (finalConfig.upstream && finalConfig.upstream !== "auto") {
      // The upstream field is just a URL string; protocol parsing happens
      // when creating UpstreamEntry objects at a higher level
    }

    return finalConfig;
  }

  /**
   * Validate the configuration and return validation results.
   */
  validate(config: AppConfig): ValidationResult {
    const result = validateConfig(config);
    // Include any warnings from config loading
    result.warnings.push(...this.configWarnings);
    return result;
  }

  /**
   * Format the configuration as YAML output for `config check` subcommand.
   */
  formatOutput(config: AppConfig): string {
    return formatOutput(config);
  }
}

// --- Exported helpers for testing ---

export {
  getDefaultConfig,
  parseUpstreamUrl,
  isValidUpstreamUrl,
  validateConfig,
  formatOutput as formatConfigOutput,
};
