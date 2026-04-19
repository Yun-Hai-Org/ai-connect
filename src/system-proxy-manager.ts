// ============================================================================
// AI-Connect - System Proxy Manager (macOS)
// Manages macOS system-level proxy settings via networksetup
// Requirements: 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7, 15.8, 15.9, 15.10
// ============================================================================

import type { ProxySnapshot, RoutingRule } from "./types.ts";

/**
 * Run a system command and return { stdout, stderr, exitCode }.
 */
async function runCommand(
  args: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const proc = Bun.spawn(args, {
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;

    return { stdout, stderr, exitCode };
  } catch (err) {
    return {
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
    };
  }
}

/**
 * Check if a command error is a permission/admin error.
 */
function isPermissionError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("requires admin") ||
    lower.includes("permission denied") ||
    lower.includes("not authorized") ||
    lower.includes("operation not permitted") ||
    lower.includes("requires root")
  );
}

/**
 * Parse the output of `networksetup -getwebproxy` or `-getsecurewebproxy`.
 *
 * Example output:
 * ```
 * Enabled: Yes
 * Server: 127.0.0.1
 * Port: 1080
 * Authenticated Proxy Enabled: 0
 * ```
 */
function parseProxyOutput(output: string): {
  enabled: boolean;
  server: string;
  port: number;
} {
  let enabled = false;
  let server = "";
  let port = 0;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();

    // Match "Enabled: Yes" or "Enabled: No"
    if (/^Enabled:\s*/i.test(trimmed)) {
      enabled = trimmed.split(":")[1]?.trim().toLowerCase() === "yes";
    }
    // Match "Server: 127.0.0.1"
    else if (/^Server:\s*/i.test(trimmed)) {
      server = trimmed.split(":").slice(1).join(":").trim();
    }
    // Match "Port: 1080"
    else if (/^Port:\s*/i.test(trimmed)) {
      const portStr = trimmed.split(":")[1]?.trim();
      port = parseInt(portStr || "0", 10) || 0;
    }
  }

  return { enabled, server, port };
}

/**
 * Parse the output of `networksetup -getsocksfirewallproxy`.
 *
 * Example output:
 * ```
 * Enabled: Yes
 * Server: 127.0.0.1
 * Port: 1081
 * Authenticated Proxy Enabled: 0
 * ```
 */
function parseSocksProxyOutput(output: string): {
  enabled: boolean;
  server: string;
  port: number;
} {
  // Same format as HTTP/HTTPS proxy output
  return parseProxyOutput(output);
}

/**
 * Parse the output of `networksetup -getproxybypassdomains`.
 *
 * Example output:
 * ```
 * *.local
 * 169.254/16
 * localhost
 * 127.0.0.1
 * ```
 *
 * Or if no bypass domains are set:
 * ```
 * There aren't any bypass domains set on Wi-Fi.
 * ```
 */
function parseBypassDomains(output: string): string[] {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // If the output indicates no bypass domains, return empty
  if (
    lines.length === 1 &&
    lines[0].toLowerCase().includes("there aren't any bypass domains")
  ) {
    return [];
  }

  return lines;
}

/**
 * Extract domains/patterns from routing rules that have action "direct".
 * These should be merged into the system proxy bypass list.
 */
export function extractDirectRuleDomains(rules: RoutingRule[]): string[] {
  return rules
    .filter((rule) => rule.action === "direct")
    .map((rule) => rule.match);
}

/**
 * Merge bypass lists, deduplicating entries (case-insensitive).
 */
function mergeBypassLists(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const list of lists) {
    for (const item of list) {
      const lower = item.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        result.push(item);
      }
    }
  }

  return result;
}

// ============================================================================
// SystemProxyManager
// ============================================================================

export class SystemProxyManager {
  private savedSnapshot: ProxySnapshot | null = null;

  /**
   * Check if the current platform is macOS.
   */
  isSupported(): boolean {
    return process.platform === "darwin";
  }

  /**
   * Detect the currently active network interface (service name).
   *
   * Uses `route get default` to find the active interface device (e.g., en0),
   * then maps it to a network service name (e.g., "Wi-Fi") via
   * `networksetup -listallhardwareports`.
   */
  async detectActiveInterface(): Promise<string> {
    if (!this.isSupported()) {
      throw new Error(
        "System proxy management is only supported on macOS. " +
          "Current platform: " +
          process.platform
      );
    }

    // Step 1: Get the default route interface device
    const routeResult = await runCommand(["route", "-n", "get", "default"]);
    if (routeResult.exitCode !== 0) {
      throw new Error(
        `Failed to detect active network interface: route command failed.\n${routeResult.stderr}`
      );
    }

    let interfaceDevice: string | null = null;
    for (const line of routeResult.stdout.split("\n")) {
      const trimmed = line.trim();
      // Match "interface: en0"
      const match = trimmed.match(/^interface:\s*(\S+)/i);
      if (match) {
        interfaceDevice = match[1];
        break;
      }
    }

    if (!interfaceDevice) {
      throw new Error(
        "Failed to detect active network interface: could not find interface in routing table output."
      );
    }

    // Step 2: Map device name to network service name
    const portsResult = await runCommand([
      "networksetup",
      "-listallhardwareports",
    ]);
    if (portsResult.exitCode !== 0) {
      throw new Error(
        `Failed to list hardware ports: networksetup command failed.\n${portsResult.stderr}`
      );
    }

    // Parse the output to find the service name for the device
    // Format:
    // Hardware Port: Wi-Fi
    // Device: en0
    // Ethernet Address: ...
    const lines = portsResult.stdout.split("\n");
    let currentServiceName: string | null = null;

    for (const line of lines) {
      const trimmed = line.trim();

      const portMatch = trimmed.match(/^Hardware Port:\s*(.+)/i);
      if (portMatch) {
        currentServiceName = portMatch[1].trim();
        continue;
      }

      const deviceMatch = trimmed.match(/^Device:\s*(\S+)/i);
      if (deviceMatch && deviceMatch[1] === interfaceDevice) {
        if (currentServiceName) {
          return currentServiceName;
        }
      }
    }

    throw new Error(
      `Failed to find network service name for interface device "${interfaceDevice}". ` +
        `The device may not have an associated network service.`
    );
  }

  /**
   * Save a snapshot of the current proxy settings for the active interface.
   */
  async saveSnapshot(): Promise<ProxySnapshot> {
    const iface = await this.detectActiveInterface();

    // Read HTTP proxy settings
    const httpResult = await runCommand([
      "networksetup",
      "-getwebproxy",
      iface,
    ]);
    this.checkPermissionError(httpResult.stderr);
    const http = parseProxyOutput(httpResult.stdout);

    // Read HTTPS proxy settings
    const httpsResult = await runCommand([
      "networksetup",
      "-getsecurewebproxy",
      iface,
    ]);
    this.checkPermissionError(httpsResult.stderr);
    const https = parseProxyOutput(httpsResult.stdout);

    // Read SOCKS proxy settings
    const socksResult = await runCommand([
      "networksetup",
      "-getsocksfirewallproxy",
      iface,
    ]);
    this.checkPermissionError(socksResult.stderr);
    const socks = parseSocksProxyOutput(socksResult.stdout);

    // Read bypass domains
    const bypassResult = await runCommand([
      "networksetup",
      "-getproxybypassdomains",
      iface,
    ]);
    this.checkPermissionError(bypassResult.stderr);
    const bypass = parseBypassDomains(bypassResult.stdout);

    const snapshot: ProxySnapshot = {
      interface: iface,
      http,
      https,
      socks,
      bypass,
    };

    this.savedSnapshot = snapshot;
    return snapshot;
  }

  /**
   * Apply proxy settings to the active network interface.
   *
   * @param config.httpPort - HTTP proxy port (bound to 127.0.0.1)
   * @param config.socksPort - SOCKS5 proxy port (bound to 127.0.0.1)
   * @param config.bypass - Bypass domain list from config
   * @param rules - Optional routing rules to extract direct-action domains for bypass
   */
  async applyProxy(
    config: { httpPort: number; socksPort: number; bypass: string[] },
    rules?: RoutingRule[]
  ): Promise<void> {
    if (!this.isSupported()) {
      throw new Error(
        "System proxy management is only supported on macOS. " +
          "Current platform: " +
          process.platform
      );
    }

    // Save snapshot before applying changes
    if (!this.savedSnapshot) {
      await this.saveSnapshot();
    }

    const iface = this.savedSnapshot!.interface;
    const host = "127.0.0.1";

    // Build the merged bypass list
    const directDomains = rules ? extractDirectRuleDomains(rules) : [];
    const bypassList = mergeBypassLists(config.bypass, directDomains);

    // Set HTTP proxy (setwebproxy <networkservice> <domain> <port>)
    const httpResult = await runCommand([
      "networksetup",
      "-setwebproxy",
      iface,
      host,
      String(config.httpPort),
    ]);
    this.checkPermissionError(httpResult.stderr);
    if (httpResult.exitCode !== 0) {
      throw new Error(
        `Failed to set HTTP proxy: ${httpResult.stderr || "unknown error"}`
      );
    }

    // Set HTTPS proxy (setsecurewebproxy <networkservice> <domain> <port>)
    const httpsResult = await runCommand([
      "networksetup",
      "-setsecurewebproxy",
      iface,
      host,
      String(config.httpPort),
    ]);
    this.checkPermissionError(httpsResult.stderr);
    if (httpsResult.exitCode !== 0) {
      throw new Error(
        `Failed to set HTTPS proxy: ${httpsResult.stderr || "unknown error"}`
      );
    }

    // Set SOCKS proxy (setsocksfirewallproxy <networkservice> <domain> <port>)
    const socksResult = await runCommand([
      "networksetup",
      "-setsocksfirewallproxy",
      iface,
      host,
      String(config.socksPort),
    ]);
    this.checkPermissionError(socksResult.stderr);
    if (socksResult.exitCode !== 0) {
      throw new Error(
        `Failed to set SOCKS proxy: ${socksResult.stderr || "unknown error"}`
      );
    }

    // Set bypass domains (setproxybypassdomains <networkservice> <domain1> <domain2> ...)
    if (bypassList.length > 0) {
      const bypassResult = await runCommand([
        "networksetup",
        "-setproxybypassdomains",
        iface,
        ...bypassList,
      ]);
      this.checkPermissionError(bypassResult.stderr);
      if (bypassResult.exitCode !== 0) {
        throw new Error(
          `Failed to set bypass domains: ${bypassResult.stderr || "unknown error"}`
        );
      }
    }
  }

  /**
   * Restore proxy settings from a saved snapshot.
   * If no snapshot is provided, uses the internally saved snapshot.
   * If no snapshot exists at all, disables all proxies on the active interface.
   */
  async restoreSnapshot(snapshot?: ProxySnapshot): Promise<void> {
    if (!this.isSupported()) {
      throw new Error(
        "System proxy management is only supported on macOS. " +
          "Current platform: " +
          process.platform
      );
    }

    const snap = snapshot ?? this.savedSnapshot;

    if (!snap) {
      // No snapshot available — disable all proxies on the active interface
      const iface = await this.detectActiveInterface();
      await this.disableAllProxies(iface);
      return;
    }

    const iface = snap.interface;

    // Restore HTTP proxy
    if (snap.http.enabled) {
      const result = await runCommand([
        "networksetup",
        "-setwebproxy",
        iface,
        snap.http.server,
        String(snap.http.port),
      ]);
      this.checkPermissionError(result.stderr);
    } else {
      const result = await runCommand([
        "networksetup",
        "-setwebproxystate",
        iface,
        "off",
      ]);
      this.checkPermissionError(result.stderr);
    }

    // Restore HTTPS proxy
    if (snap.https.enabled) {
      const result = await runCommand([
        "networksetup",
        "-setsecurewebproxy",
        iface,
        snap.https.server,
        String(snap.https.port),
      ]);
      this.checkPermissionError(result.stderr);
    } else {
      const result = await runCommand([
        "networksetup",
        "-setsecurewebproxystate",
        iface,
        "off",
      ]);
      this.checkPermissionError(result.stderr);
    }

    // Restore SOCKS proxy
    if (snap.socks.enabled) {
      const result = await runCommand([
        "networksetup",
        "-setsocksfirewallproxy",
        iface,
        snap.socks.server,
        String(snap.socks.port),
      ]);
      this.checkPermissionError(result.stderr);
    } else {
      const result = await runCommand([
        "networksetup",
        "-setsocksfirewallproxystate",
        iface,
        "off",
      ]);
      this.checkPermissionError(result.stderr);
    }

    // Restore bypass domains
    if (snap.bypass.length > 0) {
      const result = await runCommand([
        "networksetup",
        "-setproxybypassdomains",
        iface,
        ...snap.bypass,
      ]);
      this.checkPermissionError(result.stderr);
    } else {
      // Clear bypass domains by setting to "Empty" (macOS convention)
      const result = await runCommand([
        "networksetup",
        "-setproxybypassdomains",
        iface,
        "Empty",
      ]);
      this.checkPermissionError(result.stderr);
    }

    this.savedSnapshot = null;
  }

  /**
   * Get the internally saved snapshot (if any).
   */
  getSavedSnapshot(): ProxySnapshot | null {
    return this.savedSnapshot;
  }

  // --- Private helpers ---

  /**
   * Disable all proxy types on the given network interface.
   */
  private async disableAllProxies(iface: string): Promise<void> {
    const commands = [
      ["networksetup", "-setwebproxystate", iface, "off"],
      ["networksetup", "-setsecurewebproxystate", iface, "off"],
      ["networksetup", "-setsocksfirewallproxystate", iface, "off"],
    ];

    for (const cmd of commands) {
      const result = await runCommand(cmd);
      this.checkPermissionError(result.stderr);
    }
  }

  /**
   * Check if stderr indicates a permission error and throw with a helpful message.
   */
  private checkPermissionError(stderr: string): void {
    if (stderr && isPermissionError(stderr)) {
      throw new Error(
        "Permission denied: modifying system proxy settings requires administrator privileges.\n" +
          "Please run the command with sudo:\n" +
          "  sudo ai-connect proxy on\n" +
          "  sudo ai-connect proxy off\n\n" +
          "Or grant your user admin privileges in System Preferences > Users & Groups."
      );
    }
  }
}
