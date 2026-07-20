// ============================================================================
// AI-Connect - HTTP Proxy Server
// Implements HTTP proxy with CONNECT tunnel support using Bun.listen (raw TCP)
// Supports HTTPS, HTTP, and SOCKS5 upstream proxy protocols
// ============================================================================

import type { AppConfig, ActiveConnection, UpstreamEntry, RequestLogEntry } from './types.ts'
import type { RouteEngine } from './route-engine.ts'
import type { UpstreamPool } from './upstream-pool.ts'
import type { ConnectionManager } from './connection-manager.ts'
import type { ConnectionStats } from './connection-stats.ts'
import type { StructuredLogger } from './logger.ts'

// --- Constants ---

const CONNECT_TIMEOUT_MS = 30_000
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000

// --- Dependencies ---

export interface HTTPProxyDependencies {
  routeEngine: RouteEngine
  upstreamPool: UpstreamPool
  connectionManager: ConnectionManager
  connectionStats: ConnectionStats
  logger: StructuredLogger
}

// --- Per-connection state ---

interface ClientState {
  id: string
  buffer: Buffer
  phase: 'parsing-request' | 'tunneling' | 'forwarding-http' | 'closed'
  clientSocket: import('bun').Socket<ClientState>
  upstreamSocket?: import('bun').Socket<UpstreamState_> | null
  targetHost: string
  targetPort: number
  method: string
  bytesUp: number
  bytesDown: number
  upstreamName: string
  startTime: Date
  ruleName: string
  action: string
}

interface UpstreamState_ {
  clientState: ClientState
  phase:
    | 'connecting'
    | 'waiting-connect-response'
    | 'socks5-greeting'
    | 'socks5-auth'
    | 'socks5-connect'
    | 'tunneling'
    | 'forwarding-http'
  buffer: Buffer
  connectResponseBuffer: Buffer
}

// --- HTTP Request Parsing ---

interface ParsedRequest {
  method: string
  url: string
  httpVersion: string
  headers: Map<string, string>
  headerEndIndex: number
  rawHeaders: string
}

function parseHTTPRequest(data: Buffer): ParsedRequest | null {
  const headerEnd = findHeaderEnd(data)
  if (headerEnd === -1) return null

  const headerStr = data.subarray(0, headerEnd).toString('utf-8')
  const lines = headerStr.split('\r\n')
  if (lines.length === 0) return null

  const requestLine = lines[0]
  const parts = requestLine.split(' ')
  if (parts.length < 3) return null

  const method = parts[0].toUpperCase()
  const url = parts[1]
  const httpVersion = parts[2]

  const headers = new Map<string, string>()
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const key = line.substring(0, colonIdx).trim().toLowerCase()
    const value = line.substring(colonIdx + 1).trim()
    headers.set(key, value)
  }

  return {
    method,
    url,
    httpVersion,
    headers,
    headerEndIndex: headerEnd + 4, // skip \r\n\r\n
    rawHeaders: headerStr,
  }
}

function findHeaderEnd(data: Buffer): number {
  for (let i = 0; i < data.length - 3; i++) {
    if (data[i] === 0x0d && data[i + 1] === 0x0a && data[i + 2] === 0x0d && data[i + 3] === 0x0a) {
      return i
    }
  }
  return -1
}

// --- URL Parsing Helpers ---

function parseAbsoluteUrl(url: string): { host: string; port: number; path: string } | null {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname
    const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80
    const path = parsed.pathname + parsed.search + parsed.hash
    return { host, port, path: path || '/' }
  } catch {
    return null
  }
}

function parseConnectTarget(url: string): { host: string; port: number } | null {
  const colonIdx = url.lastIndexOf(':')
  if (colonIdx === -1) return null
  const host = url.substring(0, colonIdx)
  const port = parseInt(url.substring(colonIdx + 1), 10)
  if (isNaN(port) || port < 1 || port > 65535) return null
  return { host, port }
}

// --- Proxy-Authorization Header ---

function buildProxyAuthHeader(auth: { username: string; password: string }): string {
  const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64')
  return `Basic ${encoded}`
}

// --- SOCKS5 Helpers ---

function buildSocks5Greeting(needsAuth: boolean): Buffer {
  if (needsAuth) {
    // Version 5, 2 methods: NO AUTH (0x00) and USERNAME/PASSWORD (0x02)
    return Buffer.from([0x05, 0x02, 0x00, 0x02])
  }
  // Version 5, 1 method: NO AUTH (0x00)
  return Buffer.from([0x05, 0x01, 0x00])
}

function buildSocks5AuthRequest(username: string, password: string): Buffer {
  // RFC 1929: version 0x01, username length, username, password length, password
  const userBuf = Buffer.from(username, 'utf-8')
  const passBuf = Buffer.from(password, 'utf-8')
  const buf = Buffer.alloc(3 + userBuf.length + passBuf.length)
  buf[0] = 0x01 // subnegotiation version
  buf[1] = userBuf.length
  userBuf.copy(buf, 2)
  buf[2 + userBuf.length] = passBuf.length
  passBuf.copy(buf, 3 + userBuf.length)
  return buf
}

function buildSocks5ConnectRequest(host: string, port: number): Buffer {
  // SOCKS5 CONNECT: version, cmd=CONNECT(0x01), reserved, address type, address, port
  const hostBuf = Buffer.from(host, 'utf-8')
  const buf = Buffer.alloc(7 + hostBuf.length)
  buf[0] = 0x05 // version
  buf[1] = 0x01 // CONNECT
  buf[2] = 0x00 // reserved
  buf[3] = 0x03 // domain name
  buf[4] = hostBuf.length
  hostBuf.copy(buf, 5)
  buf.writeUInt16BE(port, 5 + hostBuf.length)
  return buf
}

// --- Error Responses ---

function http502Response(attempts: { name: string; reason: string }[]): string {
  const body = JSON.stringify({
    error: 'Bad Gateway',
    message: 'All upstream proxies failed',
    attempts: attempts.map((a) => ({ proxy: a.name, reason: a.reason })),
  })
  return (
    `HTTP/1.1 502 Bad Gateway\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n` +
    `\r\n` +
    body
  )
}

function http504Response(): string {
  const body = JSON.stringify({
    error: 'Gateway Timeout',
    message: 'Upstream proxy connection timed out',
  })
  return (
    `HTTP/1.1 504 Gateway Timeout\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n` +
    `\r\n` +
    body
  )
}

function http403Response(): string {
  const body = 'Forbidden: only loopback connections allowed'
  return (
    `HTTP/1.1 403 Forbidden\r\n` +
    `Content-Type: text/plain\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n` +
    `\r\n` +
    body
  )
}

function httpRejectResponse(): string {
  const body = 'Connection rejected by routing rule'
  return (
    `HTTP/1.1 403 Forbidden\r\n` +
    `Content-Type: text/plain\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n` +
    `\r\n` +
    body
  )
}

function httpConnectEstablished(): string {
  return 'HTTP/1.1 200 Connection Established\r\n\r\n'
}

// --- Generate unique connection ID ---

let connectionIdCounter = 0
function generateConnectionId(): string {
  return `http-${Date.now()}-${++connectionIdCounter}`
}

// ============================================================================
// HTTPProxyServer Implementation
// ============================================================================

export class HTTPProxyServer {
  private deps: HTTPProxyDependencies
  private server: { stop(closeActiveConnections?: boolean): void } | null = null
  private config: AppConfig | null = null

  constructor(deps: HTTPProxyDependencies) {
    this.deps = deps
  }

  async start(config: AppConfig): Promise<void> {
    this.config = config
    const { host, port } = config.listen.http
    const deps = this.deps

    try {
      this.server = Bun.listen<ClientState>({
        hostname: host,
        port,
        socket: {
          open(socket) {
            // Validate loopback source IP
            const remoteAddr = socket.remoteAddress
            if (
              remoteAddr &&
              remoteAddr !== '127.0.0.1' &&
              remoteAddr !== '::1' &&
              remoteAddr !== '::ffff:127.0.0.1'
            ) {
              deps.logger.warn('security', `Rejected non-loopback connection from ${remoteAddr}`, {
                source_ip: remoteAddr,
              })
              try {
                socket.write(http403Response())
              } catch {
                /* ignore */
              }
              socket.end()
              return
            }

            const state: ClientState = {
              id: generateConnectionId(),
              buffer: Buffer.alloc(0),
              phase: 'parsing-request',
              clientSocket: socket,
              targetHost: '',
              targetPort: 0,
              method: '',
              bytesUp: 0,
              bytesDown: 0,
              upstreamName: 'direct',
              startTime: new Date(),
              ruleName: 'default',
              action: 'proxy',
            }
            socket.data = state
          },

          data(socket, data) {
            const state = socket.data
            if (!state || state.phase === 'closed') return

            if (state.phase === 'tunneling') {
              // Forward data to upstream
              if (state.upstreamSocket) {
                state.bytesUp += data.byteLength
                state.upstreamSocket.write(data)
              }
              return
            }

            if (state.phase === 'forwarding-http') {
              // Forward remaining data to upstream
              if (state.upstreamSocket) {
                state.bytesUp += data.byteLength
                state.upstreamSocket.write(data)
              }
              return
            }

            // Accumulate data for request parsing
            state.buffer = Buffer.concat([state.buffer, Buffer.from(data)])

            // Try to parse the HTTP request
            const parsed = parseHTTPRequest(state.buffer)
            if (!parsed) {
              // Need more data, but guard against excessively large headers
              if (state.buffer.length > 65536) {
                socket.write('HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n')
                socket.end()
                state.phase = 'closed'
              }
              return
            }

            state.method = parsed.method

            if (parsed.method === 'CONNECT') {
              handleConnectRequest(state, parsed, deps, config)
            } else {
              handlePlainHTTPRequest(state, parsed, deps, config)
            }
          },

          close(socket) {
            const state = socket.data
            if (!state) return
            cleanupConnection(state, deps)
          },

          error(socket, error) {
            const state = socket.data
            if (!state) return
            deps.logger.error('connection', `Client connection error: ${error.message}`, {
              connection_id: state.id,
            })
            cleanupConnection(state, deps)
          },

          drain(_socket) {
            // Socket is ready for more writes
          },
        },
      })

      deps.logger.info('server', `HTTP proxy server listening on ${host}:${port}`, {
        host,
        port,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes('EADDRINUSE') || message.includes('address already in use')) {
        throw new Error(`Port ${port} is already in use. Cannot start HTTP proxy server.`)
      }
      throw err
    }
  }

  async stop(): Promise<void> {
    if (this.server) {
      this.server.stop(true)
      this.server = null
      this.deps.logger.info('server', 'HTTP proxy server stopped')
    }
  }
}

// ============================================================================
// CONNECT Tunnel Handling
// ============================================================================

function handleConnectRequest(
  state: ClientState,
  parsed: ParsedRequest,
  deps: HTTPProxyDependencies,
  config: AppConfig,
): void {
  const target = parseConnectTarget(parsed.url)
  if (!target) {
    state.clientSocket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n')
    state.clientSocket.end()
    state.phase = 'closed'
    return
  }

  state.targetHost = target.host
  state.targetPort = target.port

  // Route matching
  const routeMatch = deps.routeEngine.match(target.host, target.port)
  state.ruleName = routeMatch.rule?.name ?? routeMatch.rule?.match ?? 'default'
  state.action = routeMatch.action

  if (routeMatch.action === 'reject') {
    logRequest(state, deps, 403)
    state.clientSocket.write(httpRejectResponse())
    state.clientSocket.end()
    state.phase = 'closed'
    return
  }

  if (routeMatch.action === 'direct') {
    // Direct connection to target
    state.upstreamName = 'direct'
    trackConnection(state, deps, 'https-tunnel')
    connectDirect(state, target.host, target.port, deps, true)
    return
  }

  // action === "proxy" — connect via upstream
  const upstreamName = routeMatch.upstreamName
  const fallbackChain = routeMatch.fallbackChain

  connectViaUpstreamWithFailover(
    state,
    target.host,
    target.port,
    deps,
    config,
    upstreamName,
    fallbackChain,
    true, // isConnect
  )
}

// ============================================================================
// Plain HTTP Proxy Handling
// ============================================================================

function handlePlainHTTPRequest(
  state: ClientState,
  parsed: ParsedRequest,
  deps: HTTPProxyDependencies,
  config: AppConfig,
): void {
  const urlInfo = parseAbsoluteUrl(parsed.url)
  if (!urlInfo) {
    state.clientSocket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n')
    state.clientSocket.end()
    state.phase = 'closed'
    return
  }

  state.targetHost = urlInfo.host
  state.targetPort = urlInfo.port

  // Route matching
  const routeMatch = deps.routeEngine.match(urlInfo.host, urlInfo.port)
  state.ruleName = routeMatch.rule?.name ?? routeMatch.rule?.match ?? 'default'
  state.action = routeMatch.action

  if (routeMatch.action === 'reject') {
    logRequest(state, deps, 403)
    state.clientSocket.write(httpRejectResponse())
    state.clientSocket.end()
    state.phase = 'closed'
    return
  }

  if (routeMatch.action === 'direct') {
    // Direct connection: rewrite request to use relative path
    state.upstreamName = 'direct'
    trackConnection(state, deps, 'http')

    const rewrittenRequest = rewriteHTTPRequest(parsed, urlInfo.path)
    const remainingBody = state.buffer.subarray(parsed.headerEndIndex)

    connectDirectForHTTP(state, urlInfo.host, urlInfo.port, deps, rewrittenRequest, remainingBody)
    return
  }

  // action === "proxy" — forward via upstream
  const upstreamName = routeMatch.upstreamName
  const fallbackChain = routeMatch.fallbackChain

  connectViaUpstreamWithFailover(
    state,
    urlInfo.host,
    urlInfo.port,
    deps,
    config,
    upstreamName,
    fallbackChain,
    false, // not CONNECT
    parsed,
    urlInfo.path,
  )
}

// --- Rewrite HTTP request to use relative path ---

function rewriteHTTPRequest(parsed: ParsedRequest, path: string): string {
  let request = `${parsed.method} ${path} ${parsed.httpVersion}\r\n`
  for (const [key, value] of parsed.headers) {
    // Skip proxy-specific headers for direct connections
    if (key === 'proxy-authorization' || key === 'proxy-connection') continue
    request += `${key}: ${value}\r\n`
  }
  request += '\r\n'
  return request
}

// --- Build HTTP request for forwarding through upstream ---

function buildForwardRequest(parsed: ParsedRequest, upstream: UpstreamEntry | null): string {
  let request = `${parsed.method} ${parsed.url} ${parsed.httpVersion}\r\n`
  for (const [key, value] of parsed.headers) {
    // Remove existing proxy-authorization if we're adding our own
    if (key === 'proxy-authorization' && upstream?.auth) continue
    request += `${key}: ${value}\r\n`
  }
  // Add Proxy-Authorization for HTTPS/HTTP upstreams
  if (upstream?.auth && (upstream.protocol === 'https' || upstream.protocol === 'http')) {
    request += `Proxy-Authorization: ${buildProxyAuthHeader(upstream.auth)}\r\n`
  }
  request += '\r\n'
  return request
}

// ============================================================================
// Direct Connection
// ============================================================================

function connectDirect(
  state: ClientState,
  host: string,
  port: number,
  deps: HTTPProxyDependencies,
  isConnect: boolean,
): void {
  const timeout = setTimeout(() => {
    deps.logger.warn('connection', `Direct connection to ${host}:${port} timed out`, {
      connection_id: state.id,
    })
    state.clientSocket.write(http504Response())
    state.clientSocket.end()
    cleanupConnection(state, deps)
  }, CONNECT_TIMEOUT_MS)

  try {
    Bun.connect<UpstreamState_>({
      hostname: host,
      port,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          upState.phase = 'tunneling'
          state.upstreamSocket = upstreamSocket

          if (isConnect) {
            state.phase = 'tunneling'
            state.clientSocket.write(httpConnectEstablished())
            logRequest(state, deps, 200)
          } else {
            state.phase = 'forwarding-http'
          }
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase === 'closed') return
          upState.clientState.bytesDown += data.byteLength
          try {
            upState.clientState.clientSocket.write(data)
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          deps.logger.error(
            'connection',
            `Direct connection error to ${host}:${port}: ${error.message}`,
            {
              connection_id: upState.clientState.id,
            },
          )
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.write(
                `HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n`,
              )
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: 'connecting',
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamState_,
    })
  } catch (err) {
    clearTimeout(timeout)
    const message = err instanceof Error ? err.message : String(err)
    deps.logger.error('connection', `Failed to connect directly to ${host}:${port}: ${message}`, {
      connection_id: state.id,
    })
    state.clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n`)
    state.clientSocket.end()
    cleanupConnection(state, deps)
  }
}

function connectDirectForHTTP(
  state: ClientState,
  host: string,
  port: number,
  deps: HTTPProxyDependencies,
  rewrittenRequest: string,
  remainingBody: Buffer,
): void {
  const timeout = setTimeout(() => {
    deps.logger.warn('connection', `Direct HTTP connection to ${host}:${port} timed out`, {
      connection_id: state.id,
    })
    state.clientSocket.write(http504Response())
    state.clientSocket.end()
    cleanupConnection(state, deps)
  }, CONNECT_TIMEOUT_MS)

  try {
    Bun.connect<UpstreamState_>({
      hostname: host,
      port,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          upState.phase = 'forwarding-http'
          state.upstreamSocket = upstreamSocket
          state.phase = 'forwarding-http'

          // Send the rewritten request
          const reqBuf = Buffer.from(rewrittenRequest, 'utf-8')
          state.bytesUp += reqBuf.byteLength
          upstreamSocket.write(reqBuf)

          // Send any remaining body data
          if (remainingBody.length > 0) {
            state.bytesUp += remainingBody.byteLength
            upstreamSocket.write(remainingBody)
          }

          logRequest(state, deps, 200)
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase === 'closed') return
          upState.clientState.bytesDown += data.byteLength
          try {
            upState.clientState.clientSocket.write(data)
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          deps.logger.error(
            'connection',
            `Direct HTTP error to ${host}:${port}: ${error.message}`,
            {
              connection_id: upState.clientState.id,
            },
          )
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.write(
                `HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n`,
              )
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: 'connecting',
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamState_,
    })
  } catch (err) {
    clearTimeout(timeout)
    const message = err instanceof Error ? err.message : String(err)
    deps.logger.error('connection', `Failed to connect to ${host}:${port}: ${message}`, {
      connection_id: state.id,
    })
    state.clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n`)
    state.clientSocket.end()
    cleanupConnection(state, deps)
  }
}

// ============================================================================
// Upstream Connection with Failover
// ============================================================================

function connectViaUpstreamWithFailover(
  state: ClientState,
  targetHost: string,
  targetPort: number,
  deps: HTTPProxyDependencies,
  config: AppConfig,
  upstreamName: string | undefined,
  fallbackChain: string[] | undefined,
  isConnect: boolean,
  parsed?: ParsedRequest,
  relativePath?: string,
): void {
  // Build the ordered list of upstreams to try
  const candidates: string[] = []
  const attempts: { name: string; reason: string }[] = []

  // Get the healthy upstream (primary + fallback)
  const healthyState = deps.upstreamPool.getHealthyUpstream(upstreamName, fallbackChain)

  if (!healthyState) {
    // No healthy upstream available
    deps.logger.error('upstream', 'No healthy upstream proxy available', {
      connection_id: state.id,
      target: `${targetHost}:${targetPort}`,
    })
    state.clientSocket.write(
      http502Response([
        { name: upstreamName ?? 'default', reason: 'no healthy upstream available' },
      ]),
    )
    state.clientSocket.end()
    state.phase = 'closed'
    logRequest(state, deps, 502)
    return
  }

  // Build candidate list: primary, then fallbacks
  // Use the healthy upstream's name as the primary candidate
  // This ensures we try the actually healthy upstream first
  const primaryCandidate = upstreamName ?? healthyState.entry.name
  candidates.push(primaryCandidate)

  // Add fallback chain if specified and different from primary
  if (fallbackChain) {
    for (const fb of fallbackChain) {
      if (!candidates.includes(fb)) {
        candidates.push(fb)
      }
    }
  }

  // If healthy upstream is different from primary and not in fallback chain, add it
  if (!candidates.includes(healthyState.entry.name)) {
    candidates.push(healthyState.entry.name)
  }

  // Try candidates in order
  tryNextUpstream(
    state,
    targetHost,
    targetPort,
    deps,
    config,
    candidates,
    0,
    attempts,
    isConnect,
    parsed,
    relativePath,
  )
}

function tryNextUpstream(
  state: ClientState,
  targetHost: string,
  targetPort: number,
  deps: HTTPProxyDependencies,
  config: AppConfig,
  candidates: string[],
  index: number,
  attempts: { name: string; reason: string }[],
  isConnect: boolean,
  parsed?: ParsedRequest,
  relativePath?: string,
): void {
  if (index >= candidates.length) {
    // All candidates exhausted
    deps.logger.error('upstream', 'All upstream proxies failed', {
      connection_id: state.id,
      target: `${targetHost}:${targetPort}`,
      attempts,
    })
    state.clientSocket.write(http502Response(attempts))
    state.clientSocket.end()
    state.phase = 'closed'
    logRequest(state, deps, 502)
    return
  }

  const candidateName = candidates[index]
  const upstreamState = deps.upstreamPool.getUpstream(candidateName)

  if (!upstreamState || upstreamState.status === 'unhealthy') {
    // Skip unhealthy, try next
    attempts.push({ name: candidateName, reason: 'unhealthy' })
    if (index > 0) {
      deps.logger.warn(
        'failover',
        `Upstream failover: ${candidates[index - 1]} -> ${candidateName} (skipped: unhealthy)`,
        {
          from_upstream: candidates[index - 1],
          to_upstream: candidateName,
          failure_reason: 'unhealthy',
          target: `${targetHost}:${targetPort}`,
        },
      )
    }
    tryNextUpstream(
      state,
      targetHost,
      targetPort,
      deps,
      config,
      candidates,
      index + 1,
      attempts,
      isConnect,
      parsed,
      relativePath,
    )
    return
  }

  const upstream = upstreamState.entry
  state.upstreamName = upstream.name
  trackConnection(state, deps, isConnect ? 'https-tunnel' : 'http')

  const onFailure = (reason: string) => {
    attempts.push({ name: upstream.name, reason })

    // Release the tracked connection before trying next
    deps.connectionManager.release(state.id)

    if (index + 1 < candidates.length) {
      deps.logger.warn(
        'failover',
        `Upstream failover: ${upstream.name} -> ${candidates[index + 1]}`,
        {
          from_upstream: upstream.name,
          to_upstream: candidates[index + 1],
          failure_reason: reason,
          target: `${targetHost}:${targetPort}`,
        },
      )
    }

    tryNextUpstream(
      state,
      targetHost,
      targetPort,
      deps,
      config,
      candidates,
      index + 1,
      attempts,
      isConnect,
      parsed,
      relativePath,
    )
  }

  // Connect based on upstream protocol
  switch (upstream.protocol) {
    case 'https':
      connectViaHTTPSUpstream(
        state,
        upstream,
        targetHost,
        targetPort,
        deps,
        isConnect,
        onFailure,
        parsed,
        relativePath,
      )
      break
    case 'http':
      connectViaHTTPUpstream(
        state,
        upstream,
        targetHost,
        targetPort,
        deps,
        isConnect,
        onFailure,
        parsed,
        relativePath,
      )
      break
    case 'socks5':
      connectViaSOCKS5Upstream(
        state,
        upstream,
        targetHost,
        targetPort,
        deps,
        isConnect,
        onFailure,
        parsed,
        relativePath,
      )
      break
  }
}

// ============================================================================
// HTTPS Upstream Connection
// ============================================================================

function connectViaHTTPSUpstream(
  state: ClientState,
  upstream: UpstreamEntry,
  targetHost: string,
  targetPort: number,
  deps: HTTPProxyDependencies,
  isConnect: boolean,
  onFailure: (reason: string) => void,
  parsed?: ParsedRequest,
  _relativePath?: string,
): void {
  const upstreamUrl = new URL(upstream.url)
  const upstreamHost = upstreamUrl.hostname
  const upstreamPort = upstreamUrl.port ? parseInt(upstreamUrl.port, 10) : 443

  const timeout = setTimeout(() => {
    onFailure('connection_timeout')
  }, UPSTREAM_CONNECT_TIMEOUT_MS)

  try {
    Bun.connect<UpstreamState_>({
      hostname: upstreamHost,
      port: upstreamPort,
      tls: {
        rejectUnauthorized: false,
      },
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout)
          state.upstreamSocket = upstreamSocket
          const upState = upstreamSocket.data

          if (isConnect) {
            // Send CONNECT request to upstream
            upState.phase = 'waiting-connect-response'
            let connectReq = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`
            if (upstream.auth) {
              connectReq += `Proxy-Authorization: ${buildProxyAuthHeader(upstream.auth)}\r\n`
            }
            connectReq += '\r\n'
            upstreamSocket.write(connectReq)
          } else {
            // Forward the HTTP request through the upstream proxy
            upState.phase = 'forwarding-http'
            state.phase = 'forwarding-http'

            const forwardReq = buildForwardRequest(parsed!, upstream)
            const reqBuf = Buffer.from(forwardReq, 'utf-8')
            state.bytesUp += reqBuf.byteLength
            upstreamSocket.write(reqBuf)

            // Send remaining body
            const remainingBody = state.buffer.subarray(parsed!.headerEndIndex)
            if (remainingBody.length > 0) {
              state.bytesUp += remainingBody.byteLength
              upstreamSocket.write(remainingBody)
            }

            logRequest(state, deps, 200)
          }
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase === 'closed') return

          if (upState.phase === 'waiting-connect-response') {
            upState.connectResponseBuffer = Buffer.concat([
              upState.connectResponseBuffer,
              Buffer.from(data),
            ])

            const responseStr = upState.connectResponseBuffer.toString('utf-8')
            const headerEndIdx = responseStr.indexOf('\r\n\r\n')
            if (headerEndIdx === -1) return // Need more data

            const statusLine = responseStr.substring(0, responseStr.indexOf('\r\n'))
            const statusCode = parseInt(statusLine.split(' ')[1], 10)

            if (statusCode === 200) {
              upState.phase = 'tunneling'
              upState.clientState.phase = 'tunneling'
              upState.clientState.clientSocket.write(httpConnectEstablished())
              logRequest(upState.clientState, deps, 200)

              // Forward any data after the CONNECT response headers
              const remaining = upState.connectResponseBuffer.subarray(headerEndIdx + 4)
              if (remaining.length > 0) {
                upState.clientState.bytesDown += remaining.byteLength
                upState.clientState.clientSocket.write(remaining)
              }
            } else {
              onFailure(`upstream returned ${statusCode}`)
              try {
                upstreamSocket.end()
              } catch {
                /* ignore */
              }
            }
            return
          }

          // Tunneling or forwarding-http: relay data to client
          upState.clientState.bytesDown += data.byteLength
          try {
            upState.clientState.clientSocket.write(data)
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          if (upState.phase === 'waiting-connect-response' || upState.phase === 'connecting') {
            onFailure(error.message)
          } else {
            deps.logger.error('connection', `HTTPS upstream error: ${error.message}`, {
              connection_id: upState.clientState.id,
              upstream: upstream.name,
            })
            if (upState.clientState.phase !== 'closed') {
              try {
                upState.clientState.clientSocket.end()
              } catch {
                /* ignore */
              }
              cleanupConnection(upState.clientState, deps)
            }
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: 'connecting',
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamState_,
    })
  } catch (err) {
    clearTimeout(timeout)
    onFailure(err instanceof Error ? err.message : String(err))
  }
}

// ============================================================================
// HTTP Upstream Connection
// ============================================================================

function connectViaHTTPUpstream(
  state: ClientState,
  upstream: UpstreamEntry,
  targetHost: string,
  targetPort: number,
  deps: HTTPProxyDependencies,
  isConnect: boolean,
  onFailure: (reason: string) => void,
  parsed?: ParsedRequest,
  _relativePath?: string,
): void {
  let upstreamHost: string
  let upstreamPort: number
  try {
    const upstreamUrl = new URL(upstream.url)
    upstreamHost = upstreamUrl.hostname
    upstreamPort = upstreamUrl.port ? parseInt(upstreamUrl.port, 10) : 8080
  } catch {
    onFailure('invalid upstream URL')
    return
  }

  const timeout = setTimeout(() => {
    onFailure('connection_timeout')
  }, UPSTREAM_CONNECT_TIMEOUT_MS)

  try {
    Bun.connect<UpstreamState_>({
      hostname: upstreamHost,
      port: upstreamPort,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout)
          state.upstreamSocket = upstreamSocket
          const upState = upstreamSocket.data

          if (isConnect) {
            // Send CONNECT request to upstream HTTP proxy
            upState.phase = 'waiting-connect-response'
            let connectReq = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`
            if (upstream.auth) {
              connectReq += `Proxy-Authorization: ${buildProxyAuthHeader(upstream.auth)}\r\n`
            }
            connectReq += '\r\n'
            upstreamSocket.write(connectReq)
          } else {
            // Forward the HTTP request through the upstream proxy
            upState.phase = 'forwarding-http'
            state.phase = 'forwarding-http'

            const forwardReq = buildForwardRequest(parsed!, upstream)
            const reqBuf = Buffer.from(forwardReq, 'utf-8')
            state.bytesUp += reqBuf.byteLength
            upstreamSocket.write(reqBuf)

            // Send remaining body
            const remainingBody = state.buffer.subarray(parsed!.headerEndIndex)
            if (remainingBody.length > 0) {
              state.bytesUp += remainingBody.byteLength
              upstreamSocket.write(remainingBody)
            }

            logRequest(state, deps, 200)
          }
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase === 'closed') return

          if (upState.phase === 'waiting-connect-response') {
            upState.connectResponseBuffer = Buffer.concat([
              upState.connectResponseBuffer,
              Buffer.from(data),
            ])

            const responseStr = upState.connectResponseBuffer.toString('utf-8')
            const headerEndIdx = responseStr.indexOf('\r\n\r\n')
            if (headerEndIdx === -1) return

            const statusLine = responseStr.substring(0, responseStr.indexOf('\r\n'))
            const statusCode = parseInt(statusLine.split(' ')[1], 10)

            if (statusCode === 200) {
              upState.phase = 'tunneling'
              upState.clientState.phase = 'tunneling'
              upState.clientState.clientSocket.write(httpConnectEstablished())
              logRequest(upState.clientState, deps, 200)

              const remaining = upState.connectResponseBuffer.subarray(headerEndIdx + 4)
              if (remaining.length > 0) {
                upState.clientState.bytesDown += remaining.byteLength
                upState.clientState.clientSocket.write(remaining)
              }
            } else {
              onFailure(`upstream returned ${statusCode}`)
              try {
                upstreamSocket.end()
              } catch {
                /* ignore */
              }
            }
            return
          }

          // Relay data to client
          upState.clientState.bytesDown += data.byteLength
          try {
            upState.clientState.clientSocket.write(data)
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          if (upState.phase === 'waiting-connect-response' || upState.phase === 'connecting') {
            onFailure(error.message)
          } else {
            deps.logger.error('connection', `HTTP upstream error: ${error.message}`, {
              connection_id: upState.clientState.id,
              upstream: upstream.name,
            })
            if (upState.clientState.phase !== 'closed') {
              try {
                upState.clientState.clientSocket.end()
              } catch {
                /* ignore */
              }
              cleanupConnection(upState.clientState, deps)
            }
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: 'connecting',
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamState_,
    })
  } catch (err) {
    clearTimeout(timeout)
    onFailure(err instanceof Error ? err.message : String(err))
  }
}

// ============================================================================
// SOCKS5 Upstream Connection
// ============================================================================

function connectViaSOCKS5Upstream(
  state: ClientState,
  upstream: UpstreamEntry,
  targetHost: string,
  targetPort: number,
  deps: HTTPProxyDependencies,
  isConnect: boolean,
  onFailure: (reason: string) => void,
  parsed?: ParsedRequest,
  relativePath?: string,
): void {
  let upstreamHost: string
  let upstreamPort: number
  try {
    // socks5:// URLs need special handling
    const normalizedUrl = upstream.url.replace(/^socks5:\/\//, 'http://')
    const upstreamUrl = new URL(normalizedUrl)
    upstreamHost = upstreamUrl.hostname
    upstreamPort = upstreamUrl.port ? parseInt(upstreamUrl.port, 10) : 1080
  } catch {
    onFailure('invalid upstream URL')
    return
  }

  const needsAuth = !!(upstream.auth?.username && upstream.auth?.password)

  const timeout = setTimeout(() => {
    onFailure('connection_timeout')
  }, UPSTREAM_CONNECT_TIMEOUT_MS)

  try {
    Bun.connect<UpstreamState_>({
      hostname: upstreamHost,
      port: upstreamPort,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout)
          state.upstreamSocket = upstreamSocket
          const upState = upstreamSocket.data

          // Start SOCKS5 handshake: send greeting
          upState.phase = 'socks5-greeting'
          upstreamSocket.write(buildSocks5Greeting(needsAuth))
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase === 'closed') return

          upState.buffer = Buffer.concat([upState.buffer, Buffer.from(data)])

          if (upState.phase === 'socks5-greeting') {
            // Expect: [version, method]
            if (upState.buffer.length < 2) return

            const version = upState.buffer[0]
            const method = upState.buffer[1]
            upState.buffer = upState.buffer.subarray(2)

            if (version !== 0x05) {
              onFailure(`SOCKS5 handshake failed: invalid version 0x${version.toString(16)}`)
              try {
                upstreamSocket.end()
              } catch {
                /* ignore */
              }
              return
            }

            if (method === 0x02 && needsAuth) {
              // Username/password auth required
              upState.phase = 'socks5-auth'
              upstreamSocket.write(
                buildSocks5AuthRequest(upstream.auth!.username, upstream.auth!.password),
              )
              return
            }

            if (method === 0x00) {
              // No auth needed, proceed to CONNECT
              upState.phase = 'socks5-connect'
              upstreamSocket.write(buildSocks5ConnectRequest(targetHost, targetPort))
              return
            }

            if (method === 0xff) {
              onFailure('SOCKS5 handshake failed: no acceptable auth method')
              try {
                upstreamSocket.end()
              } catch {
                /* ignore */
              }
              return
            }

            // Unexpected method
            onFailure(`SOCKS5 handshake failed: unexpected method 0x${method.toString(16)}`)
            try {
              upstreamSocket.end()
            } catch {
              /* ignore */
            }
            return
          }

          if (upState.phase === 'socks5-auth') {
            // Expect: [version, status] — RFC 1929
            if (upState.buffer.length < 2) return

            const authVersion = upState.buffer[0]
            const authStatus = upState.buffer[1]
            upState.buffer = upState.buffer.subarray(2)

            if (authVersion !== 0x01 || authStatus !== 0x00) {
              onFailure(`SOCKS5 authentication failed: status 0x${authStatus.toString(16)}`)
              try {
                upstreamSocket.end()
              } catch {
                /* ignore */
              }
              return
            }

            // Auth succeeded, send CONNECT command
            upState.phase = 'socks5-connect'
            upstreamSocket.write(buildSocks5ConnectRequest(targetHost, targetPort))
            return
          }

          if (upState.phase === 'socks5-connect') {
            // Expect SOCKS5 reply: [version, rep, rsv, atyp, addr..., port]
            // Minimum: 4 bytes header + variable address + 2 bytes port
            if (upState.buffer.length < 4) return

            const rep = upState.buffer[1]
            const atyp = upState.buffer[3]

            // Calculate expected reply length
            let expectedLen = 4 + 2 // header + port
            if (atyp === 0x01) {
              expectedLen += 4 // IPv4
            } else if (atyp === 0x03) {
              if (upState.buffer.length < 5) return
              expectedLen += 1 + upState.buffer[4] // domain length + domain
            } else if (atyp === 0x04) {
              expectedLen += 16 // IPv6
            }

            if (upState.buffer.length < expectedLen) return

            // Consume the reply
            upState.buffer = upState.buffer.subarray(expectedLen)

            if (rep !== 0x00) {
              const reasons: Record<number, string> = {
                0x01: 'general SOCKS server failure',
                0x02: 'connection not allowed by ruleset',
                0x03: 'network unreachable',
                0x04: 'host unreachable',
                0x05: 'connection refused',
                0x06: 'TTL expired',
                0x07: 'command not supported',
                0x08: 'address type not supported',
              }
              onFailure(
                `SOCKS5 CONNECT failed: ${reasons[rep] ?? `unknown error 0x${rep.toString(16)}`}`,
              )
              try {
                upstreamSocket.end()
              } catch {
                /* ignore */
              }
              return
            }

            // SOCKS5 tunnel established
            if (isConnect) {
              upState.phase = 'tunneling'
              upState.clientState.phase = 'tunneling'
              upState.clientState.clientSocket.write(httpConnectEstablished())
              logRequest(upState.clientState, deps, 200)

              // Forward any remaining buffered data
              if (upState.buffer.length > 0) {
                upState.clientState.bytesDown += upState.buffer.byteLength
                upState.clientState.clientSocket.write(upState.buffer)
                upState.buffer = Buffer.alloc(0)
              }
            } else {
              // For plain HTTP through SOCKS5: send the rewritten request
              upState.phase = 'forwarding-http'
              upState.clientState.phase = 'forwarding-http'

              if (parsed && relativePath) {
                const rewrittenReq = rewriteHTTPRequest(parsed, relativePath)
                const reqBuf = Buffer.from(rewrittenReq, 'utf-8')
                upState.clientState.bytesUp += reqBuf.byteLength
                upstreamSocket.write(reqBuf)

                const remainingBody = upState.clientState.buffer.subarray(parsed.headerEndIndex)
                if (remainingBody.length > 0) {
                  upState.clientState.bytesUp += remainingBody.byteLength
                  upstreamSocket.write(remainingBody)
                }
              }

              logRequest(upState.clientState, deps, 200)

              // Forward any remaining buffered data from SOCKS5 reply
              if (upState.buffer.length > 0) {
                upState.clientState.bytesDown += upState.buffer.byteLength
                upState.clientState.clientSocket.write(upState.buffer)
                upState.buffer = Buffer.alloc(0)
              }
            }
            return
          }

          // Tunneling or forwarding-http: relay data to client
          upState.clientState.bytesDown += data.byteLength
          try {
            upState.clientState.clientSocket.write(data)
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data
          if (upState.clientState.phase !== 'closed') {
            try {
              upState.clientState.clientSocket.end()
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps)
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout)
          const upState = upstreamSocket.data
          if (
            upState.phase === 'socks5-greeting' ||
            upState.phase === 'socks5-auth' ||
            upState.phase === 'socks5-connect' ||
            upState.phase === 'connecting'
          ) {
            onFailure(error.message)
          } else {
            deps.logger.error('connection', `SOCKS5 upstream error: ${error.message}`, {
              connection_id: upState.clientState.id,
              upstream: upstream.name,
            })
            if (upState.clientState.phase !== 'closed') {
              try {
                upState.clientState.clientSocket.end()
              } catch {
                /* ignore */
              }
              cleanupConnection(upState.clientState, deps)
            }
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: 'connecting',
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamState_,
    })
  } catch (err) {
    clearTimeout(timeout)
    onFailure(err instanceof Error ? err.message : String(err))
  }
}

// ============================================================================
// Connection Tracking, Logging, and Cleanup
// ============================================================================

function trackConnection(
  state: ClientState,
  deps: HTTPProxyDependencies,
  protocol: 'http' | 'https-tunnel',
): void {
  const conn: ActiveConnection = {
    id: state.id,
    clientAddr: state.clientSocket.remoteAddress ?? 'unknown',
    targetHost: state.targetHost,
    targetPort: state.targetPort,
    protocol,
    upstream: state.upstreamName !== 'direct' ? state.upstreamName : undefined,
    startTime: state.startTime,
  }
  deps.connectionManager.track(conn)
  deps.connectionManager.onClose(state.id, () => {
    try {
      state.clientSocket.end()
    } catch {
      /* ignore */
    }
    if (state.upstreamSocket) {
      try {
        state.upstreamSocket.end()
      } catch {
        /* ignore */
      }
    }
  })
}

function logRequest(state: ClientState, deps: HTTPProxyDependencies, status: number): void {
  const target = state.targetPort ? `${state.targetHost}:${state.targetPort}` : state.targetHost

  const entry: RequestLogEntry = {
    timestamp: new Date().toISOString(),
    level: status >= 500 ? 'error' : 'info',
    event: 'request',
    message: `${state.method} ${target}`,
    method: state.method,
    target,
    rule: state.ruleName,
    action: state.action as 'proxy' | 'direct' | 'reject',
    status,
    upstream: state.upstreamName !== 'direct' ? state.upstreamName : undefined,
  }

  deps.logger.logRequest(entry)
}

function cleanupConnection(state: ClientState, deps: HTTPProxyDependencies): void {
  if (state.phase === 'closed') return
  state.phase = 'closed'

  // Record traffic stats
  deps.connectionStats.recordTraffic(state.upstreamName, state.bytesUp, state.bytesDown)
  deps.connectionStats.recordRequest(state.upstreamName, true)

  // Release connection tracking
  deps.connectionManager.release(state.id)

  // Close upstream socket if still open
  if (state.upstreamSocket) {
    try {
      state.upstreamSocket.end()
    } catch {
      /* ignore */
    }
    state.upstreamSocket = null
  }
}
