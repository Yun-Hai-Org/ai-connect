// ============================================================================
// AI-Connect - Gateway Detection
// Implements automatic default gateway detection using system routing table
// Requirements: 6.3, 6.4, 6.5
// ============================================================================

import type { StructuredLogger } from "./logger.ts";

/**
 * Detect the default gateway address from the system routing table.
 *
 * On macOS (darwin): parses `netstat -rn` output, looking for the "default"
 * route entry and extracting the gateway IP address.
 *
 * On Linux: parses `ip route` output, looking for "default via X.X.X.X".
 *
 * @param logger - StructuredLogger instance for logging the detected gateway
 * @returns The detected gateway IP address as a string
 * @throws Error if gateway detection fails
 */
export async function detectGateway(logger: StructuredLogger): Promise<string> {
  const platform = process.platform;

  let gateway: string | null = null;

  if (platform === "darwin") {
    gateway = await detectGatewayMacOS();
  } else if (platform === "linux") {
    gateway = await detectGatewayLinux();
  } else {
    throw new Error(
      `Gateway auto-detection is not supported on platform "${platform}". ` +
        `Please specify an upstream proxy address explicitly.`
    );
  }

  if (!gateway) {
    throw new Error(
      "Failed to detect default gateway address from system routing table. " +
        "Please specify an upstream proxy address explicitly."
    );
  }

  logger.info("gateway_detection", `Detected default gateway: ${gateway}`, {
    gateway,
    platform,
  });

  return gateway;
}

/**
 * Detect the default gateway on macOS by parsing `netstat -rn` output.
 *
 * Looks for a line starting with "default" in the routing table and extracts
 * the gateway address from the second column.
 *
 * Example netstat -rn output:
 * ```
 * Routing tables
 *
 * Internet:
 * Destination        Gateway            Flags  ...
 * default            192.168.1.1        UGScg  ...
 * ```
 */
async function detectGatewayMacOS(): Promise<string | null> {
  const output = await runCommand(["netstat", "-rn"]);
  if (!output) return null;

  const lines = output.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("default")) continue;

    // Split on whitespace to get columns
    const columns = trimmed.split(/\s+/);
    if (columns.length >= 2) {
      const gateway = columns[1];
      // Validate it looks like an IP address (IPv4)
      if (isIPv4Address(gateway)) {
        return gateway;
      }
      // On macOS, the gateway might have a link-local suffix like "%en0" — strip it
      const stripped = gateway.replace(/%.*$/, "");
      if (isIPv4Address(stripped)) {
        return stripped;
      }
    }
  }

  return null;
}

/**
 * Detect the default gateway on Linux by parsing `ip route` output.
 *
 * Looks for a line starting with "default via" and extracts the IP address.
 *
 * Example ip route output:
 * ```
 * default via 192.168.1.1 dev eth0 proto dhcp metric 100
 * 192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.100
 * ```
 */
async function detectGatewayLinux(): Promise<string | null> {
  const output = await runCommand(["ip", "route"]);
  if (!output) return null;

  const lines = output.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    // Match "default via X.X.X.X"
    const match = trimmed.match(/^default\s+via\s+(\S+)/);
    if (match && match[1]) {
      const gateway = match[1];
      if (isIPv4Address(gateway)) {
        return gateway;
      }
    }
  }

  return null;
}

/**
 * Run a system command and return its stdout output.
 * Returns null if the command fails or produces no output.
 */
async function runCommand(args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(args, {
      stdout: "pipe",
      stderr: "pipe",
    });

    const output = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      return null;
    }

    return output;
  } catch {
    return null;
  }
}

/**
 * Check if a string is a valid IPv4 address.
 */
function isIPv4Address(str: string): boolean {
  const parts = str.split(".");
  if (parts.length !== 4) return false;

  for (const part of parts) {
    const num = parseInt(part, 10);
    if (isNaN(num) || num < 0 || num > 255 || String(num) !== part) {
      return false;
    }
  }

  return true;
}

// --- Exported helpers for testing ---

export { isIPv4Address, detectGatewayMacOS, detectGatewayLinux };
