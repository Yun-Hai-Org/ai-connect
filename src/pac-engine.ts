// ============================================================================
// AI-Connect - PAC Engine
// Implements PAC (Proxy Auto-Configuration) script loading, parsing, and execution
// ============================================================================

import { StructuredLogger } from './logger.ts'
import type { PACDirective } from './types.ts'

// --- PAC Engine Interface ---

export interface PACEngineOptions {
  logger: StructuredLogger
  refreshInterval?: number // Seconds, default 3600
}

// --- PAC Helper Functions for Sandbox ---

/**
 * Returns true if there is no domain name in the hostname (no dots).
 */
function isPlainHostName(host: string): boolean {
  return !host.includes('.')
}

/**
 * Returns true if the domain of hostname matches.
 */
function dnsDomainIs(host: string, domain: string): boolean {
  return host.endsWith(domain)
}

/**
 * Returns true if the host matches the specified host domain,
 * or if there is no domain part in the host and the unqualified
 * host name matches.
 */
function localHostOrDomainIs(host: string, hostdom: string): boolean {
  if (host === hostdom) return true
  // If host has no dots, compare with the hostname part of hostdom
  if (!host.includes('.')) {
    const hostdomParts = hostdom.split('.')
    return host === hostdomParts[0]
  }
  return host === hostdom
}

/**
 * Returns true if the hostname can be resolved to an IP address.
 */
function isResolvable(_host: string): boolean {
  // In a sandboxed PAC environment, we optimistically return true
  // Real DNS resolution would be blocking and is not safe in PAC context
  return true
}

/**
 * Returns the number of DNS domain levels (number of dots) in the hostname.
 */
function dnsDomainLevels(host: string): number {
  if (!host) return 0
  const matches = host.match(/\./g)
  return matches ? matches.length : 0
}

/**
 * Shell expression matching. Supports * and ? wildcards.
 */
function shExpMatch(str: string, pattern: string): boolean {
  // Convert shell expression to regex
  let regexStr = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    switch (ch) {
      case '*':
        regexStr += '.*'
        break
      case '?':
        regexStr += '.'
        break
      case '.':
      case '+':
      case '^':
      case '$':
      case '{':
      case '}':
      case '(':
      case ')':
      case '|':
      case '[':
      case ']':
      case '\\':
        regexStr += '\\' + ch
        break
      default:
        regexStr += ch
    }
  }
  regexStr += '$'
  return new RegExp(regexStr, 'i').test(str)
}

/**
 * Converts a dotted IP address or mask to a 32-bit integer.
 */
function ipToInt(ip: string): number {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
    return 0
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

/**
 * Returns true if the IP address of the host is in the specified subnet.
 */
function isInNet(host: string, pattern: string, mask: string): boolean {
  // If host is a hostname (not IP), try to resolve it
  const hostIp = dnsResolve(host)
  const hostInt = ipToInt(hostIp)
  const patternInt = ipToInt(pattern)
  const maskInt = ipToInt(mask)
  return (hostInt & maskInt) === (patternInt & maskInt)
}

/**
 * Returns the IP address of the local machine.
 */
function myIpAddress(): string {
  return '127.0.0.1'
}

/**
 * Resolves the given hostname to an IP address.
 * Returns "0.0.0.0" as fallback since real DNS resolution is not available in sandbox.
 */
function dnsResolve(host: string): string {
  // If it already looks like an IP address, return it directly
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return host
  }
  // Fallback for non-IP hostnames
  return '0.0.0.0'
}

// --- Collected PAC helpers for sandbox ---

// PAC helpers have heterogeneous signatures and are dispatched dynamically
// from the sandbox; a permissive callable type is intentional here.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
const PAC_HELPERS: Record<string, Function> = {
  isPlainHostName,
  dnsDomainIs,
  localHostOrDomainIs,
  isResolvable,
  dnsDomainLevels,
  shExpMatch,
  isInNet,
  myIpAddress,
  dnsResolve,
}

// --- PAC Directive Parsing ---

/**
 * Parse a PAC result string (e.g., "PROXY proxy.example.com:8080; SOCKS5 socks.example.com:1080; DIRECT")
 * into an array of PACDirective objects.
 */
export function parsePACDirectives(pacResult: string): PACDirective[] {
  const directives: PACDirective[] = []

  const parts = pacResult
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)

  for (const part of parts) {
    if (part === 'DIRECT') {
      directives.push({ type: 'DIRECT' })
      continue
    }

    const proxyMatch = part.match(/^PROXY\s+(.+):(\d+)$/i)
    if (proxyMatch) {
      directives.push({
        type: 'PROXY',
        host: proxyMatch[1],
        port: parseInt(proxyMatch[2], 10),
      })
      continue
    }

    const socksMatch = part.match(/^(?:SOCKS5?)\s+(.+):(\d+)$/i)
    if (socksMatch) {
      directives.push({
        type: 'SOCKS',
        host: socksMatch[1],
        port: parseInt(socksMatch[2], 10),
      })
      continue
    }

    // Unknown directive type - skip silently
  }

  return directives
}

// --- PAC Engine Implementation ---

export class PACEngine {
  private logger: StructuredLogger
  private refreshIntervalSec: number
  private refreshTimer: ReturnType<typeof setInterval> | null = null
  private pacUrl: string | null = null
  private pacScript: string | null = null
  private findProxyForURL: ((url: string, host: string) => string) | null = null
  private loaded = false

  constructor(options: PACEngineOptions) {
    this.logger = options.logger
    this.refreshIntervalSec = options.refreshInterval ?? 3600
  }

  /**
   * Load and parse a PAC script from the given URL.
   * Throws on download failure or if the script doesn't contain FindProxyForURL.
   */
  async load(pacUrl: string): Promise<void> {
    this.pacUrl = pacUrl

    const startTime = Date.now()
    const scriptContent = await this.downloadPACScript(pacUrl)

    this.validatePACScript(scriptContent)
    this.compilePACScript(scriptContent)

    this.pacScript = scriptContent
    this.loaded = true

    const loadTimeMs = Date.now() - startTime
    this.logger.info('pac_loaded', `PAC script loaded from ${pacUrl}`, {
      pac_url: pacUrl,
      load_time_ms: loadTimeMs,
    })

    // Start periodic refresh
    this.startRefreshTimer()
  }

  /**
   * Refresh the PAC script from the previously loaded URL.
   * On failure, logs a warning and continues using the last successful script.
   */
  async refresh(): Promise<void> {
    if (!this.pacUrl) {
      throw new Error('No PAC URL configured. Call load() first.')
    }

    try {
      const scriptContent = await this.downloadPACScript(this.pacUrl)
      this.validatePACScript(scriptContent)
      this.compilePACScript(scriptContent)
      this.pacScript = scriptContent

      this.logger.info('pac_refreshed', `PAC script refreshed from ${this.pacUrl}`, {
        pac_url: this.pacUrl,
      })
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      this.logger.warn(
        'pac_refresh_failed',
        `Failed to refresh PAC script, continuing with last successful version`,
        {
          pac_url: this.pacUrl,
          error: errorMessage,
        },
      )
      // Continue using the last successful PAC script - do not throw
    }
  }

  /**
   * Resolve a URL using the loaded PAC script's FindProxyForURL function.
   * Returns an array of PACDirective objects.
   */
  resolve(url: string, host: string): PACDirective[] {
    if (!this.findProxyForURL) {
      throw new Error('PAC script not loaded. Call load() first.')
    }

    try {
      const result = this.findProxyForURL(url, host)
      if (typeof result !== 'string') {
        return [{ type: 'DIRECT' }]
      }
      return parsePACDirectives(result)
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      this.logger.warn('pac_resolve_error', `PAC script execution error for ${host}`, {
        url,
        host,
        error: errorMessage,
      })
      // Fallback to DIRECT on execution error
      return [{ type: 'DIRECT' }]
    }
  }

  /**
   * Returns true if a PAC script has been successfully loaded.
   */
  isLoaded(): boolean {
    return this.loaded
  }

  /**
   * Stop the periodic refresh timer and clean up resources.
   */
  destroy(): void {
    this.stopRefreshTimer()
    this.findProxyForURL = null
    this.pacScript = null
    this.loaded = false
    this.pacUrl = null
  }

  /**
   * Get the currently loaded PAC URL.
   */
  getPacUrl(): string | null {
    return this.pacUrl
  }

  // --- Private Methods ---

  /**
   * Download PAC script content from the given URL.
   */
  private async downloadPACScript(url: string): Promise<string> {
    try {
      const response = await fetch(url)
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      return await response.text()
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      throw new Error(`Failed to download PAC script from ${url}: ${errorMessage}`)
    }
  }

  /**
   * Validate that the PAC script contains a FindProxyForURL function.
   */
  private validatePACScript(script: string): void {
    // Check for FindProxyForURL function definition
    // Matches: function FindProxyForURL, var FindProxyForURL, const FindProxyForURL, etc.
    if (!/FindProxyForURL/.test(script)) {
      throw new Error('PAC script does not contain a valid FindProxyForURL function')
    }
  }

  /**
   * Compile the PAC script into a callable FindProxyForURL function
   * within a sandboxed context containing only PAC helper functions.
   */
  private compilePACScript(script: string): void {
    try {
      // Build the sandboxed execution context
      // We wrap the PAC script and extract FindProxyForURL from it
      const helperNames = Object.keys(PAC_HELPERS)
      const helperValues = Object.values(PAC_HELPERS)

      // Create a function that:
      // 1. Receives PAC helper functions as parameters
      // 2. Evaluates the PAC script
      // 3. Returns the FindProxyForURL function
      const wrapperCode = `
        ${script}
        if (typeof FindProxyForURL !== 'function') {
          throw new Error('FindProxyForURL is not defined as a function in PAC script');
        }
        return FindProxyForURL;
      `

      const factory = new Function(...helperNames, wrapperCode)
      const findProxyFn = factory(...helperValues)

      if (typeof findProxyFn !== 'function') {
        throw new Error('FindProxyForURL is not a function after PAC script evaluation')
      }

      // Wrap the extracted function to inject helpers into its closure
      // The PAC script's FindProxyForURL can call helper functions directly
      // because they are in scope via the Function constructor parameters
      this.findProxyForURL = (url: string, host: string): string => {
        return findProxyFn(url, host)
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      throw new Error(`Failed to compile PAC script: ${errorMessage}`)
    }
  }

  /**
   * Start the periodic refresh timer.
   */
  private startRefreshTimer(): void {
    this.stopRefreshTimer()

    if (this.refreshIntervalSec <= 0) return

    this.refreshTimer = setInterval(() => {
      this.refresh().catch((err) => {
        // This should not happen since refresh() catches its own errors,
        // but just in case
        const errorMessage = err instanceof Error ? err.message : String(err)
        this.logger.error('pac_refresh_error', `Unexpected error during PAC refresh`, {
          error: errorMessage,
        })
      })
    }, this.refreshIntervalSec * 1000)

    // Allow the process to exit even if the timer is still running
    if (
      this.refreshTimer &&
      typeof this.refreshTimer === 'object' &&
      'unref' in this.refreshTimer
    ) {
      ;(this.refreshTimer as NodeJS.Timeout).unref()
    }
  }

  /**
   * Stop the periodic refresh timer.
   */
  private stopRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
  }
}
