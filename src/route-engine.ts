// ============================================================================
// RouteEngine - Routing rule matching engine
// ============================================================================

import type {
  RoutingRule,
  RouteMatch,
  CompiledRule,
} from "./types.ts";

export interface ValidationError {
  rule: RoutingRule;
  field: string;
  message: string;
}

// --- CIDR / IP Utilities ---

/**
 * Parse an IPv4 address string into a 32-bit numeric value.
 * Returns null if the string is not a valid IPv4 address.
 */
function parseIPv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255 || part !== String(num)) {
      return null;
    }
    result = (result << 8) | num;
  }
  // Convert to unsigned 32-bit
  return result >>> 0;
}

/**
 * Check if a string looks like an IPv4 address (four dot-separated numbers).
 */
function isIPv4(str: string): boolean {
  return parseIPv4(str) !== null;
}

/**
 * Check if a string is a CIDR notation (e.g., 192.168.0.0/16).
 */
function isCIDR(str: string): boolean {
  const slashIndex = str.indexOf("/");
  if (slashIndex === -1) return false;
  const ip = str.substring(0, slashIndex);
  const prefixStr = str.substring(slashIndex + 1);
  if (!isIPv4(ip)) return false;
  const prefix = Number(prefixStr);
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= 32;
}

/**
 * Create a matcher function for a CIDR range.
 */
function createCIDRMatcher(cidr: string): (host: string) => boolean {
  const slashIndex = cidr.indexOf("/");
  const networkIP = parseIPv4(cidr.substring(0, slashIndex))!;
  const prefixLen = Number(cidr.substring(slashIndex + 1));

  // Build the mask: e.g., /16 → 0xFFFF0000
  const mask = prefixLen === 0 ? 0 : ((0xFFFFFFFF << (32 - prefixLen)) >>> 0);
  const network = (networkIP & mask) >>> 0;

  return (host: string): boolean => {
    const hostIP = parseIPv4(host);
    if (hostIP === null) return false;
    return ((hostIP & mask) >>> 0) === network;
  };
}

/**
 * Create a matcher function for an exact IP address.
 */
function createIPMatcher(ip: string): (host: string) => boolean {
  const targetIP = parseIPv4(ip)!;
  return (host: string): boolean => {
    const hostIP = parseIPv4(host);
    if (hostIP === null) return false;
    return hostIP === targetIP;
  };
}

// --- Domain Matching Utilities ---

/**
 * Check if a match pattern is a domain wildcard (starts with `*.`).
 */
function isDomainWildcard(pattern: string): boolean {
  return pattern.startsWith("*.");
}

/**
 * Create a matcher function for a domain wildcard pattern.
 * `*.github.com` matches `sub.github.com`, `a.b.github.com`, but NOT `github.com`.
 */
function createDomainWildcardMatcher(pattern: string): (host: string) => boolean {
  // Remove the leading "*" to get ".github.com"
  const suffix = pattern.substring(1).toLowerCase();
  return (host: string): boolean => {
    const lowerHost = host.toLowerCase();
    return lowerHost.endsWith(suffix) && lowerHost.length > suffix.length;
  };
}

/**
 * Create a matcher function for an exact domain match.
 * `google.com` matches only `google.com` (case-insensitive).
 */
function createExactDomainMatcher(domain: string): (host: string) => boolean {
  const lowerDomain = domain.toLowerCase();
  return (host: string): boolean => {
    return host.toLowerCase() === lowerDomain;
  };
}

// --- Rule Compilation ---

/**
 * Compile a RoutingRule into a CompiledRule with a precomputed matcher function.
 */
function compileRule(rule: RoutingRule): CompiledRule {
  const pattern = rule.match;
  let matcher: (host: string) => boolean;

  if (isCIDR(pattern)) {
    matcher = createCIDRMatcher(pattern);
  } else if (isIPv4(pattern)) {
    matcher = createIPMatcher(pattern);
  } else if (isDomainWildcard(pattern)) {
    matcher = createDomainWildcardMatcher(pattern);
  } else {
    // Exact domain match
    matcher = createExactDomainMatcher(pattern);
  }

  return {
    name: rule.name ?? rule.match,
    matcher,
    action: rule.action,
    upstreamName: rule.upstream,
    fallbackChain: rule.fallback,
  };
}

// --- Internal compiled rule with original reference ---

interface InternalRule {
  original: RoutingRule;
  compiled: CompiledRule;
}

// --- RouteEngine Implementation ---

export class RouteEngine {
  private rules: InternalRule[] = [];
  private defaultAction: "proxy" | "direct" | "reject";

  constructor(defaultAction: "proxy" | "direct" | "reject" = "proxy") {
    this.defaultAction = defaultAction;
  }

  /**
   * Add a routing rule. Rules are evaluated in insertion order (first-match-wins).
   */
  addRule(rule: RoutingRule): void {
    this.rules.push({
      original: rule,
      compiled: compileRule(rule),
    });
  }

  /**
   * Match a host against the compiled rules. Returns the first matching rule's
   * action, or the default action if no rule matches.
   *
   * The `port` parameter is accepted for interface compatibility but is not
   * currently used in matching logic (rules match on host/IP only).
   */
  match(host: string, _port: number): RouteMatch {
    for (const { original, compiled } of this.rules) {
      if (compiled.matcher(host)) {
        return {
          rule: original,
          action: compiled.action,
          upstreamName: compiled.upstreamName,
          fallbackChain: compiled.fallbackChain,
        };
      }
    }

    // No rule matched — use default action
    return {
      rule: null,
      action: this.defaultAction,
    };
  }

  /**
   * Validate a set of routing rules against a list of known upstream names.
   * Returns an array of validation errors (empty if all rules are valid).
   */
  validateRules(rules: RoutingRule[], upstreamNames: string[]): ValidationError[] {
    const errors: ValidationError[] = [];
    const nameSet = new Set(upstreamNames);

    for (const rule of rules) {
      // Validate upstream reference
      if (rule.upstream && !nameSet.has(rule.upstream)) {
        errors.push({
          rule,
          field: "upstream",
          message: `Upstream "${rule.upstream}" is not defined in the upstream pool`,
        });
      }

      // Validate fallback chain references
      if (rule.fallback) {
        for (const fallbackName of rule.fallback) {
          if (!nameSet.has(fallbackName)) {
            errors.push({
              rule,
              field: "fallback",
              message: `Fallback upstream "${fallbackName}" is not defined in the upstream pool`,
            });
          }
        }
      }

      // Validate match pattern is not empty
      if (!rule.match || rule.match.trim() === "") {
        errors.push({
          rule,
          field: "match",
          message: "Match pattern cannot be empty",
        });
      }

      // Validate action is one of the allowed values
      if (!["proxy", "direct", "reject"].includes(rule.action)) {
        errors.push({
          rule,
          field: "action",
          message: `Invalid action "${rule.action}". Must be "proxy", "direct", or "reject"`,
        });
      }
    }

    return errors;
  }

  /**
   * Get the current default action.
   */
  getDefaultAction(): "proxy" | "direct" | "reject" {
    return this.defaultAction;
  }

  /**
   * Set the default action for unmatched hosts.
   */
  setDefaultAction(action: "proxy" | "direct" | "reject"): void {
    this.defaultAction = action;
  }

  /**
   * Get the number of compiled rules.
   */
  getRuleCount(): number {
    return this.rules.length;
  }

  /**
   * Clear all compiled rules.
   */
  clearRules(): void {
    this.rules = [];
  }
}
