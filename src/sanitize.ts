// ============================================================================
// AI-Connect - Credential Sanitization Utilities
// Strips usernames, passwords, and auth objects from data before logging or API output
// ============================================================================

import type { UpstreamEntry, UpstreamState, AppConfig } from "./types.ts";

/**
 * Mask a URL by replacing embedded credentials (user:pass@host) with (***@host).
 * Handles https://, http://, and socks5:// schemes.
 */
export function sanitizeUrl(url: string): string {
  // Match user:pass@ pattern in URLs
  return url.replace(
    /^((?:https?|socks5):\/\/)[^@]+@/,
    "$1***:***@",
  );
}

/**
 * Sanitize an UpstreamEntry: mask URL credentials and redact auth object.
 */
export function sanitizeUpstreamEntry(entry: UpstreamEntry): UpstreamEntry {
  return {
    ...entry,
    url: sanitizeUrl(entry.url),
    auth: entry.auth ? { username: "***", password: "***" } : undefined,
  };
}

/**
 * Sanitize an UpstreamState for API output.
 */
export function sanitizeUpstreamState(state: UpstreamState): {
  entry: UpstreamEntry;
  status: string;
  lastCheck: string | null;
  lastError?: string;
} {
  return {
    entry: sanitizeUpstreamEntry(state.entry),
    status: state.status,
    lastCheck: state.lastCheck?.toISOString() ?? null,
    lastError: state.lastError,
  };
}

/**
 * Sanitize an AppConfig for API output: mask upstream URLs and auth fields.
 */
export function sanitizeConfig(config: AppConfig): AppConfig {
  const sanitized = { ...config };

  if (sanitized.upstream) {
    sanitized.upstream = sanitizeUrl(sanitized.upstream);
  }

  if (sanitized.upstreams) {
    sanitized.upstreams = sanitized.upstreams.map(sanitizeUpstreamEntry);
  }

  if (sanitized.auth) {
    sanitized.auth = { username: "***", password: "***" };
  }

  return sanitized;
}
