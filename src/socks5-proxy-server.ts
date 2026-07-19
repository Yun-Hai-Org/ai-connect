// ============================================================================
// AI-Connect - SOCKS5 Proxy Server
// Implements SOCKS5 proxy with protocol state machine using Bun.listen (raw TCP)
// Supports HTTPS, HTTP, and SOCKS5 upstream proxy protocols
// ============================================================================

import type {
  AppConfig,
  ActiveConnection,
  UpstreamEntry,
  RequestLogEntry,
} from "./types.ts";
import type { RouteEngine } from "./route-engine.ts";
import type { UpstreamPool } from "./upstream-pool.ts";
import type { ConnectionManager } from "./connection-manager.ts";
import type { ConnectionStats } from "./connection-stats.ts";
import type { StructuredLogger } from "./logger.ts";

// --- Constants ---

const CONNECT_TIMEOUT_MS = 30_000;
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000;

// --- SOCKS5 Protocol Constants ---

const SOCKS5_VERSION = 0x05;
const SOCKS5_AUTH_NONE = 0x00;
const SOCKS5_AUTH_NO_ACCEPTABLE = 0xff;

const SOCKS5_CMD_CONNECT = 0x01;
const SOCKS5_CMD_BIND = 0x02;
const SOCKS5_CMD_UDP = 0x03;

const SOCKS5_ATYP_IPV4 = 0x01;
const SOCKS5_ATYP_DOMAIN = 0x03;
const SOCKS5_ATYP_IPV6 = 0x04;

const SOCKS5_REP_SUCCESS = 0x00;
const SOCKS5_REP_GENERAL_FAILURE = 0x01;
const SOCKS5_REP_CONNECTION_NOT_ALLOWED = 0x02;
const SOCKS5_REP_NETWORK_UNREACHABLE = 0x03;
const SOCKS5_REP_HOST_UNREACHABLE = 0x04;
const SOCKS5_REP_CONNECTION_REFUSED = 0x05;
const SOCKS5_REP_TTL_EXPIRED = 0x06;
const SOCKS5_REP_COMMAND_NOT_SUPPORTED = 0x07;
const SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED = 0x08;

// --- Dependencies ---

export interface SOCKS5ProxyDependencies {
  routeEngine: RouteEngine;
  upstreamPool: UpstreamPool;
  connectionManager: ConnectionManager;
  connectionStats: ConnectionStats;
  logger: StructuredLogger;
}

// --- Per-connection state ---

type SOCKS5Phase =
  | "wait-greeting"
  | "wait-request"
  | "connecting"
  | "tunneling"
  | "closed";

interface ClientState {
  id: string;
  buffer: Buffer;
  phase: SOCKS5Phase;
  clientSocket: import("bun").Socket<ClientState>;
  upstreamSocket?: import("bun").Socket<UpstreamSocketState> | null;
  targetHost: string;
  targetPort: number;
  bytesUp: number;
  bytesDown: number;
  upstreamName: string;
  startTime: Date;
  ruleName: string;
  action: string;
}

interface UpstreamSocketState {
  clientState: ClientState;
  phase:
    | "connecting"
    | "waiting-connect-response"
    | "socks5-greeting"
    | "socks5-auth"
    | "socks5-connect"
    | "tunneling";
  buffer: Buffer;
  connectResponseBuffer: Buffer;
}

// --- SOCKS5 Response Builders ---

/**
 * Build a SOCKS5 greeting response selecting NO AUTH method.
 */
function buildGreetingResponse(): Buffer {
  return Buffer.from([SOCKS5_VERSION, SOCKS5_AUTH_NONE]);
}

/**
 * Build a SOCKS5 reply with the given reply code.
 * Uses IPv4 address type with zeroed bind address and port.
 */
function buildSocks5Reply(replyCode: number): Buffer {
  // [version, rep, rsv, atyp(IPv4), bind_addr(4 bytes), bind_port(2 bytes)]
  return Buffer.from([
    SOCKS5_VERSION,
    replyCode,
    0x00, // reserved
    SOCKS5_ATYP_IPV4,
    0,
    0,
    0,
    0, // bind address
    0,
    0, // bind port
  ]);
}

// --- SOCKS5 Upstream Helpers (same as HTTP proxy server) ---

function buildUpstreamSocks5Greeting(needsAuth: boolean): Buffer {
  if (needsAuth) {
    return Buffer.from([0x05, 0x02, 0x00, 0x02]);
  }
  return Buffer.from([0x05, 0x01, 0x00]);
}

function buildUpstreamSocks5AuthRequest(
  username: string,
  password: string,
): Buffer {
  const userBuf = Buffer.from(username, "utf-8");
  const passBuf = Buffer.from(password, "utf-8");
  const buf = Buffer.alloc(3 + userBuf.length + passBuf.length);
  buf[0] = 0x01;
  buf[1] = userBuf.length;
  userBuf.copy(buf, 2);
  buf[2 + userBuf.length] = passBuf.length;
  passBuf.copy(buf, 3 + userBuf.length);
  return buf;
}

function buildUpstreamSocks5ConnectRequest(host: string, port: number): Buffer {
  const hostBuf = Buffer.from(host, "utf-8");
  const buf = Buffer.alloc(7 + hostBuf.length);
  buf[0] = 0x05;
  buf[1] = 0x01; // CONNECT
  buf[2] = 0x00;
  buf[3] = 0x03; // domain
  buf[4] = hostBuf.length;
  hostBuf.copy(buf, 5);
  buf.writeUInt16BE(port, 5 + hostBuf.length);
  return buf;
}

// --- Proxy-Authorization Header ---

function buildProxyAuthHeader(auth: {
  username: string;
  password: string;
}): string {
  const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString(
    "base64",
  );
  return `Basic ${encoded}`;
}

// --- Generate unique connection ID ---

let connectionIdCounter = 0;
function generateConnectionId(): string {
  return `socks5-${Date.now()}-${++connectionIdCounter}`;
}

// --- SOCKS5 Greeting Parsing ---

interface ParsedGreeting {
  version: number;
  methods: number[];
  totalLength: number;
}

function parseGreeting(data: Buffer): ParsedGreeting | null {
  if (data.length < 2) return null;
  const version = data[0];
  const nmethods = data[1];
  const totalLength = 2 + nmethods;
  if (data.length < totalLength) return null;
  const methods: number[] = [];
  for (let i = 0; i < nmethods; i++) {
    methods.push(data[2 + i]);
  }
  return { version, methods, totalLength };
}

// --- SOCKS5 Request Parsing ---

interface ParsedRequest {
  version: number;
  command: number;
  addressType: number;
  address: string;
  port: number;
  totalLength: number;
}

function parseSocks5Request(data: Buffer): ParsedRequest | null {
  // Minimum: version(1) + cmd(1) + rsv(1) + atyp(1) + addr(variable) + port(2)
  if (data.length < 4) return null;

  const version = data[0];
  const command = data[1];
  // data[2] is reserved
  const addressType = data[3];

  let address: string;
  let offset: number;

  if (addressType === SOCKS5_ATYP_IPV4) {
    if (data.length < 10) return null; // 4 header + 4 addr + 2 port
    address = `${data[4]}.${data[5]}.${data[6]}.${data[7]}`;
    offset = 8;
  } else if (addressType === SOCKS5_ATYP_DOMAIN) {
    if (data.length < 5) return null;
    const domainLen = data[4];
    if (data.length < 5 + domainLen + 2) return null;
    address = data.subarray(5, 5 + domainLen).toString("utf-8");
    offset = 5 + domainLen;
  } else if (addressType === SOCKS5_ATYP_IPV6) {
    if (data.length < 22) return null; // 4 header + 16 addr + 2 port
    const parts: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      parts.push(data.readUInt16BE(4 + i).toString(16));
    }
    address = parts.join(":");
    offset = 20;
  } else {
    return null;
  }

  const port = data.readUInt16BE(offset);
  const totalLength = offset + 2;

  return { version, command, addressType, address, port, totalLength };
}

// ============================================================================
// SOCKS5ProxyServer Implementation
// ============================================================================

export class SOCKS5ProxyServer {
  private deps: SOCKS5ProxyDependencies;
  private server: { stop(closeActiveConnections?: boolean): void } | null =
    null;
  private config: AppConfig | null = null;

  constructor(deps: SOCKS5ProxyDependencies) {
    this.deps = deps;
  }

  async start(config: AppConfig): Promise<void> {
    this.config = config;
    const { host, port } = config.listen.socks5;
    const deps = this.deps;

    try {
      this.server = Bun.listen<ClientState>({
        hostname: host,
        port,
        socket: {
          open(socket) {
            // Validate loopback source IP
            const remoteAddr = socket.remoteAddress;
            if (
              remoteAddr &&
              remoteAddr !== "127.0.0.1" &&
              remoteAddr !== "::1" &&
              remoteAddr !== "::ffff:127.0.0.1"
            ) {
              deps.logger.warn(
                "security",
                `Rejected non-loopback SOCKS5 connection from ${remoteAddr}`,
                {
                  source_ip: remoteAddr,
                },
              );
              socket.end();
              return;
            }

            const state: ClientState = {
              id: generateConnectionId(),
              buffer: Buffer.alloc(0),
              phase: "wait-greeting",
              clientSocket: socket,
              targetHost: "",
              targetPort: 0,
              bytesUp: 0,
              bytesDown: 0,
              upstreamName: "direct",
              startTime: new Date(),
              ruleName: "default",
              action: "proxy",
            };
            socket.data = state;
          },

          data(socket, data) {
            const state = socket.data;
            if (!state || state.phase === "closed") return;

            if (state.phase === "tunneling") {
              // Forward data to upstream
              if (state.upstreamSocket) {
                state.bytesUp += data.byteLength;
                state.upstreamSocket.write(data);
              }
              return;
            }

            // Accumulate data for protocol parsing
            state.buffer = Buffer.concat([state.buffer, Buffer.from(data)]);

            if (state.phase === "wait-greeting") {
              handleGreeting(state, deps);
            } else if (state.phase === "wait-request") {
              handleRequest(state, deps, config);
            }
          },

          close(socket) {
            const state = socket.data;
            if (!state) return;
            cleanupConnection(state, deps);
          },

          error(socket, error) {
            const state = socket.data;
            if (!state) return;
            deps.logger.error(
              "connection",
              `SOCKS5 client connection error: ${error.message}`,
              {
                connection_id: state.id,
              },
            );
            cleanupConnection(state, deps);
          },

          drain(_socket) {
            // Socket is ready for more writes
          },
        },
      });

      deps.logger.info(
        "server",
        `SOCKS5 proxy server listening on ${host}:${port}`,
        {
          host,
          port,
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes("EADDRINUSE") ||
        message.includes("address already in use")
      ) {
        throw new Error(
          `Port ${port} is already in use. Cannot start SOCKS5 proxy server.`,
        );
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
      this.deps.logger.info("server", "SOCKS5 proxy server stopped");
    }
  }
}

// ============================================================================
// SOCKS5 Greeting Handling
// ============================================================================

function handleGreeting(
  state: ClientState,
  deps: SOCKS5ProxyDependencies,
): void {
  const greeting = parseGreeting(state.buffer);
  if (!greeting) return; // Need more data

  // Validate version
  if (greeting.version !== SOCKS5_VERSION) {
    deps.logger.warn(
      "socks5",
      `Invalid SOCKS5 version: 0x${greeting.version.toString(16)}`,
      {
        connection_id: state.id,
      },
    );
    state.clientSocket.end();
    state.phase = "closed";
    return;
  }

  // Check if NO AUTH (0x00) is among the offered methods
  if (!greeting.methods.includes(SOCKS5_AUTH_NONE)) {
    // No acceptable auth method — respond with 0xFF
    deps.logger.warn("socks5", "No acceptable SOCKS5 auth method offered", {
      connection_id: state.id,
      methods: greeting.methods,
    });
    state.clientSocket.write(
      Buffer.from([SOCKS5_VERSION, SOCKS5_AUTH_NO_ACCEPTABLE]),
    );
    state.clientSocket.end();
    state.phase = "closed";
    return;
  }

  // Consume the greeting bytes and respond with NO AUTH
  state.buffer = state.buffer.subarray(greeting.totalLength);
  state.clientSocket.write(buildGreetingResponse());
  state.phase = "wait-request";

  // If there's remaining data in the buffer, try to parse the request immediately
  if (state.buffer.length > 0) {
    // The config is captured in the closure from the server's data handler,
    // but we need it here. We'll handle this by checking in the data handler.
    // For now, just return and let the data handler re-enter.
  }
}

// ============================================================================
// SOCKS5 Request Handling
// ============================================================================

function handleRequest(
  state: ClientState,
  deps: SOCKS5ProxyDependencies,
  config: AppConfig,
): void {
  const request = parseSocks5Request(state.buffer);
  if (!request) return; // Need more data

  // Validate version
  if (request.version !== SOCKS5_VERSION) {
    deps.logger.warn(
      "socks5",
      `Invalid SOCKS5 request version: 0x${request.version.toString(16)}`,
      {
        connection_id: state.id,
      },
    );
    state.clientSocket.write(buildSocks5Reply(SOCKS5_REP_GENERAL_FAILURE));
    state.clientSocket.end();
    state.phase = "closed";
    return;
  }

  // Reject unsupported commands (BIND, UDP)
  if (
    request.command === SOCKS5_CMD_BIND ||
    request.command === SOCKS5_CMD_UDP
  ) {
    deps.logger.warn(
      "socks5",
      `Unsupported SOCKS5 command: 0x${request.command.toString(16)}`,
      {
        connection_id: state.id,
        command: request.command,
      },
    );
    state.clientSocket.write(
      buildSocks5Reply(SOCKS5_REP_COMMAND_NOT_SUPPORTED),
    );
    state.clientSocket.end();
    state.phase = "closed";
    return;
  }

  if (request.command !== SOCKS5_CMD_CONNECT) {
    state.clientSocket.write(
      buildSocks5Reply(SOCKS5_REP_COMMAND_NOT_SUPPORTED),
    );
    state.clientSocket.end();
    state.phase = "closed";
    return;
  }

  // Consume the request bytes
  state.buffer = state.buffer.subarray(request.totalLength);
  state.targetHost = request.address;
  state.targetPort = request.port;
  state.phase = "connecting";

  // Route matching
  const routeMatch = deps.routeEngine.match(request.address, request.port);
  state.ruleName = routeMatch.rule?.name ?? routeMatch.rule?.match ?? "default";
  state.action = routeMatch.action;

  if (routeMatch.action === "reject") {
    logRequest(state, deps, SOCKS5_REP_CONNECTION_NOT_ALLOWED);
    state.clientSocket.write(
      buildSocks5Reply(SOCKS5_REP_CONNECTION_NOT_ALLOWED),
    );
    state.clientSocket.end();
    state.phase = "closed";
    return;
  }

  if (routeMatch.action === "direct") {
    state.upstreamName = "direct";
    trackConnection(state, deps);
    connectDirect(state, request.address, request.port, deps);
    return;
  }

  // action === "proxy" — connect via upstream
  const upstreamName = routeMatch.upstreamName;
  const fallbackChain = routeMatch.fallbackChain;

  connectViaUpstreamWithFailover(
    state,
    request.address,
    request.port,
    deps,
    config,
    upstreamName,
    fallbackChain,
  );
}

// ============================================================================
// Direct Connection
// ============================================================================

function connectDirect(
  state: ClientState,
  host: string,
  port: number,
  deps: SOCKS5ProxyDependencies,
): void {
  const timeout = setTimeout(() => {
    deps.logger.warn(
      "connection",
      `Direct connection to ${host}:${port} timed out (SOCKS5)`,
      {
        connection_id: state.id,
      },
    );
    state.clientSocket.write(buildSocks5Reply(SOCKS5_REP_TTL_EXPIRED));
    state.clientSocket.end();
    cleanupConnection(state, deps);
  }, CONNECT_TIMEOUT_MS);

  try {
    Bun.connect<UpstreamSocketState>({
      hostname: host,
      port,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout);
          state.upstreamSocket = upstreamSocket;
          const upState = upstreamSocket.data;
          upState.phase = "tunneling";
          state.phase = "tunneling";

          // Send SOCKS5 success reply
          state.clientSocket.write(buildSocks5Reply(SOCKS5_REP_SUCCESS));
          logRequest(state, deps, SOCKS5_REP_SUCCESS);

          // Forward any buffered data from the client
          if (state.buffer.length > 0) {
            state.bytesUp += state.buffer.byteLength;
            upstreamSocket.write(state.buffer);
            state.buffer = Buffer.alloc(0);
          }
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase === "closed") return;
          upState.clientState.bytesDown += data.byteLength;
          try {
            upState.clientState.clientSocket.write(data);
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase !== "closed") {
            try {
              upState.clientState.clientSocket.end();
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps);
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout);
          const upState = upstreamSocket.data;
          deps.logger.error(
            "connection",
            `Direct connection error to ${host}:${port} (SOCKS5): ${error.message}`,
            {
              connection_id: upState.clientState.id,
            },
          );
          if (upState.clientState.phase !== "closed") {
            try {
              upState.clientState.clientSocket.write(
                buildSocks5Reply(SOCKS5_REP_HOST_UNREACHABLE),
              );
              upState.clientState.clientSocket.end();
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps);
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: "connecting",
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamSocketState,
    });
  } catch (err) {
    clearTimeout(timeout);
    const message = err instanceof Error ? err.message : String(err);
    deps.logger.error(
      "connection",
      `Failed to connect directly to ${host}:${port} (SOCKS5): ${message}`,
      {
        connection_id: state.id,
      },
    );
    state.clientSocket.write(buildSocks5Reply(SOCKS5_REP_HOST_UNREACHABLE));
    state.clientSocket.end();
    cleanupConnection(state, deps);
  }
}

// ============================================================================
// Upstream Connection with Failover
// ============================================================================

function connectViaUpstreamWithFailover(
  state: ClientState,
  targetHost: string,
  targetPort: number,
  deps: SOCKS5ProxyDependencies,
  config: AppConfig,
  upstreamName: string | undefined,
  fallbackChain: string[] | undefined,
): void {
  const attempts: { name: string; reason: string }[] = [];

  const healthyState = deps.upstreamPool.getHealthyUpstream(
    upstreamName,
    fallbackChain,
  );

  if (!healthyState) {
    deps.logger.error(
      "upstream",
      "No healthy upstream proxy available (SOCKS5)",
      {
        connection_id: state.id,
        target: `${targetHost}:${targetPort}`,
      },
    );
    state.clientSocket.write(buildSocks5Reply(SOCKS5_REP_GENERAL_FAILURE));
    state.clientSocket.end();
    state.phase = "closed";
    logRequest(state, deps, SOCKS5_REP_GENERAL_FAILURE);
    return;
  }

  // Build candidate list: primary, then fallbacks
  // Use the healthy upstream's name as the primary candidate
  const primaryCandidate = upstreamName ?? healthyState.entry.name;
  const candidates: string[] = [];
  candidates.push(primaryCandidate);

  // Add fallback chain if specified and different from primary
  if (fallbackChain) {
    for (const fb of fallbackChain) {
      if (!candidates.includes(fb)) {
        candidates.push(fb);
      }
    }
  }

  // If healthy upstream is different from primary and not in fallback chain, add it
  if (!candidates.includes(healthyState.entry.name)) {
    candidates.push(healthyState.entry.name);
  }

  tryNextUpstream(
    state,
    targetHost,
    targetPort,
    deps,
    config,
    candidates,
    0,
    attempts,
  );
}

function tryNextUpstream(
  state: ClientState,
  targetHost: string,
  targetPort: number,
  deps: SOCKS5ProxyDependencies,
  config: AppConfig,
  candidates: string[],
  index: number,
  attempts: { name: string; reason: string }[],
): void {
  if (index >= candidates.length) {
    deps.logger.error("upstream", "All upstream proxies failed (SOCKS5)", {
      connection_id: state.id,
      target: `${targetHost}:${targetPort}`,
      attempts,
    });
    state.clientSocket.write(buildSocks5Reply(SOCKS5_REP_GENERAL_FAILURE));
    state.clientSocket.end();
    state.phase = "closed";
    logRequest(state, deps, SOCKS5_REP_GENERAL_FAILURE);
    return;
  }

  const candidateName = candidates[index];
  const upstreamState = deps.upstreamPool.getUpstream(candidateName);

  if (!upstreamState || upstreamState.status === "unhealthy") {
    attempts.push({ name: candidateName, reason: "unhealthy" });
    if (index > 0) {
      deps.logger.warn(
        "failover",
        `Upstream failover (SOCKS5): ${candidates[index - 1]} -> ${candidateName} (skipped: unhealthy)`,
        {
          from_upstream: candidates[index - 1],
          to_upstream: candidateName,
          failure_reason: "unhealthy",
          target: `${targetHost}:${targetPort}`,
        },
      );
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
    );
    return;
  }

  const upstream = upstreamState.entry;
  state.upstreamName = upstream.name;
  trackConnection(state, deps);

  const onFailure = (reason: string) => {
    attempts.push({ name: upstream.name, reason });
    deps.connectionManager.release(state.id);

    if (index + 1 < candidates.length) {
      deps.logger.warn(
        "failover",
        `Upstream failover (SOCKS5): ${upstream.name} -> ${candidates[index + 1]}`,
        {
          from_upstream: upstream.name,
          to_upstream: candidates[index + 1],
          failure_reason: reason,
          target: `${targetHost}:${targetPort}`,
        },
      );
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
    );
  };

  switch (upstream.protocol) {
    case "https":
      connectViaHTTPSUpstream(
        state,
        upstream,
        targetHost,
        targetPort,
        deps,
        onFailure,
      );
      break;
    case "http":
      connectViaHTTPUpstream(
        state,
        upstream,
        targetHost,
        targetPort,
        deps,
        onFailure,
      );
      break;
    case "socks5":
      connectViaSOCKS5Upstream(
        state,
        upstream,
        targetHost,
        targetPort,
        deps,
        onFailure,
      );
      break;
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
  deps: SOCKS5ProxyDependencies,
  onFailure: (reason: string) => void,
): void {
  const upstreamUrl = new URL(upstream.url);
  const upstreamHost = upstreamUrl.hostname;
  const upstreamPort = upstreamUrl.port ? parseInt(upstreamUrl.port, 10) : 443;

  const timeout = setTimeout(() => {
    onFailure("connection_timeout");
  }, UPSTREAM_CONNECT_TIMEOUT_MS);

  try {
    Bun.connect<UpstreamSocketState>({
      hostname: upstreamHost,
      port: upstreamPort,
      tls: {
        rejectUnauthorized: false,
      },
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout);
          state.upstreamSocket = upstreamSocket;
          const upState = upstreamSocket.data;

          // Send HTTP CONNECT request to upstream
          upState.phase = "waiting-connect-response";
          let connectReq = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
          if (upstream.auth) {
            connectReq += `Proxy-Authorization: ${buildProxyAuthHeader(upstream.auth)}\r\n`;
          }
          connectReq += "\r\n";
          upstreamSocket.write(connectReq);
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase === "closed") return;

          if (upState.phase === "waiting-connect-response") {
            upState.connectResponseBuffer = Buffer.concat([
              upState.connectResponseBuffer,
              Buffer.from(data),
            ]);

            const responseStr = upState.connectResponseBuffer.toString("utf-8");
            const headerEndIdx = responseStr.indexOf("\r\n\r\n");
            if (headerEndIdx === -1) return; // Need more data

            const statusLine = responseStr.substring(
              0,
              responseStr.indexOf("\r\n"),
            );
            const statusCode = parseInt(statusLine.split(" ")[1], 10);

            if (statusCode === 200) {
              upState.phase = "tunneling";
              upState.clientState.phase = "tunneling";

              // Send SOCKS5 success reply to client
              upState.clientState.clientSocket.write(
                buildSocks5Reply(SOCKS5_REP_SUCCESS),
              );
              logRequest(upState.clientState, deps, SOCKS5_REP_SUCCESS);

              // Forward any data after the CONNECT response headers
              const remaining = upState.connectResponseBuffer.subarray(
                headerEndIdx + 4,
              );
              if (remaining.length > 0) {
                upState.clientState.bytesDown += remaining.byteLength;
                upState.clientState.clientSocket.write(remaining);
              }

              // Forward any buffered client data
              if (upState.clientState.buffer.length > 0) {
                upState.clientState.bytesUp +=
                  upState.clientState.buffer.byteLength;
                upstreamSocket.write(upState.clientState.buffer);
                upState.clientState.buffer = Buffer.alloc(0);
              }
            } else {
              onFailure(`upstream returned ${statusCode}`);
              try {
                upstreamSocket.end();
              } catch {
                /* ignore */
              }
            }
            return;
          }

          // Tunneling: relay data to client
          upState.clientState.bytesDown += data.byteLength;
          try {
            upState.clientState.clientSocket.write(data);
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase !== "closed") {
            try {
              upState.clientState.clientSocket.end();
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps);
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout);
          const upState = upstreamSocket.data;
          if (
            upState.phase === "waiting-connect-response" ||
            upState.phase === "connecting"
          ) {
            onFailure(error.message);
          } else {
            deps.logger.error(
              "connection",
              `HTTPS upstream error (SOCKS5): ${error.message}`,
              {
                connection_id: upState.clientState.id,
                upstream: upstream.name,
              },
            );
            if (upState.clientState.phase !== "closed") {
              try {
                upState.clientState.clientSocket.end();
              } catch {
                /* ignore */
              }
              cleanupConnection(upState.clientState, deps);
            }
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: "connecting",
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamSocketState,
    });
  } catch (err) {
    clearTimeout(timeout);
    onFailure(err instanceof Error ? err.message : String(err));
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
  deps: SOCKS5ProxyDependencies,
  onFailure: (reason: string) => void,
): void {
  let upstreamHost: string;
  let upstreamPort: number;
  try {
    const upstreamUrl = new URL(upstream.url);
    upstreamHost = upstreamUrl.hostname;
    upstreamPort = upstreamUrl.port ? parseInt(upstreamUrl.port, 10) : 8080;
  } catch {
    onFailure("invalid upstream URL");
    return;
  }

  const timeout = setTimeout(() => {
    onFailure("connection_timeout");
  }, UPSTREAM_CONNECT_TIMEOUT_MS);

  try {
    Bun.connect<UpstreamSocketState>({
      hostname: upstreamHost,
      port: upstreamPort,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout);
          state.upstreamSocket = upstreamSocket;
          const upState = upstreamSocket.data;

          // Send HTTP CONNECT request to upstream
          upState.phase = "waiting-connect-response";
          let connectReq = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
          if (upstream.auth) {
            connectReq += `Proxy-Authorization: ${buildProxyAuthHeader(upstream.auth)}\r\n`;
          }
          connectReq += "\r\n";
          upstreamSocket.write(connectReq);
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase === "closed") return;

          if (upState.phase === "waiting-connect-response") {
            upState.connectResponseBuffer = Buffer.concat([
              upState.connectResponseBuffer,
              Buffer.from(data),
            ]);

            const responseStr = upState.connectResponseBuffer.toString("utf-8");
            const headerEndIdx = responseStr.indexOf("\r\n\r\n");
            if (headerEndIdx === -1) return;

            const statusLine = responseStr.substring(
              0,
              responseStr.indexOf("\r\n"),
            );
            const statusCode = parseInt(statusLine.split(" ")[1], 10);

            if (statusCode === 200) {
              upState.phase = "tunneling";
              upState.clientState.phase = "tunneling";

              // Send SOCKS5 success reply to client
              upState.clientState.clientSocket.write(
                buildSocks5Reply(SOCKS5_REP_SUCCESS),
              );
              logRequest(upState.clientState, deps, SOCKS5_REP_SUCCESS);

              const remaining = upState.connectResponseBuffer.subarray(
                headerEndIdx + 4,
              );
              if (remaining.length > 0) {
                upState.clientState.bytesDown += remaining.byteLength;
                upState.clientState.clientSocket.write(remaining);
              }

              // Forward any buffered client data
              if (upState.clientState.buffer.length > 0) {
                upState.clientState.bytesUp +=
                  upState.clientState.buffer.byteLength;
                upstreamSocket.write(upState.clientState.buffer);
                upState.clientState.buffer = Buffer.alloc(0);
              }
            } else {
              onFailure(`upstream returned ${statusCode}`);
              try {
                upstreamSocket.end();
              } catch {
                /* ignore */
              }
            }
            return;
          }

          // Relay data to client
          upState.clientState.bytesDown += data.byteLength;
          try {
            upState.clientState.clientSocket.write(data);
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase !== "closed") {
            try {
              upState.clientState.clientSocket.end();
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps);
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout);
          const upState = upstreamSocket.data;
          if (
            upState.phase === "waiting-connect-response" ||
            upState.phase === "connecting"
          ) {
            onFailure(error.message);
          } else {
            deps.logger.error(
              "connection",
              `HTTP upstream error (SOCKS5): ${error.message}`,
              {
                connection_id: upState.clientState.id,
                upstream: upstream.name,
              },
            );
            if (upState.clientState.phase !== "closed") {
              try {
                upState.clientState.clientSocket.end();
              } catch {
                /* ignore */
              }
              cleanupConnection(upState.clientState, deps);
            }
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: "connecting",
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamSocketState,
    });
  } catch (err) {
    clearTimeout(timeout);
    onFailure(err instanceof Error ? err.message : String(err));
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
  deps: SOCKS5ProxyDependencies,
  onFailure: (reason: string) => void,
): void {
  let upstreamHost: string;
  let upstreamPort: number;
  try {
    const normalizedUrl = upstream.url.replace(/^socks5:\/\//, "http://");
    const upstreamUrl = new URL(normalizedUrl);
    upstreamHost = upstreamUrl.hostname;
    upstreamPort = upstreamUrl.port ? parseInt(upstreamUrl.port, 10) : 1080;
  } catch {
    onFailure("invalid upstream URL");
    return;
  }

  const needsAuth = !!(upstream.auth?.username && upstream.auth?.password);

  const timeout = setTimeout(() => {
    onFailure("connection_timeout");
  }, UPSTREAM_CONNECT_TIMEOUT_MS);

  try {
    Bun.connect<UpstreamSocketState>({
      hostname: upstreamHost,
      port: upstreamPort,
      socket: {
        open(upstreamSocket) {
          clearTimeout(timeout);
          state.upstreamSocket = upstreamSocket;
          const upState = upstreamSocket.data;

          // Start SOCKS5 handshake with upstream
          upState.phase = "socks5-greeting";
          upstreamSocket.write(buildUpstreamSocks5Greeting(needsAuth));
        },

        data(upstreamSocket, data) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase === "closed") return;

          upState.buffer = Buffer.concat([upState.buffer, Buffer.from(data)]);

          if (upState.phase === "socks5-greeting") {
            if (upState.buffer.length < 2) return;

            const version = upState.buffer[0];
            const method = upState.buffer[1];
            upState.buffer = upState.buffer.subarray(2);

            if (version !== 0x05) {
              onFailure(
                `SOCKS5 upstream handshake failed: invalid version 0x${version.toString(16)}`,
              );
              try {
                upstreamSocket.end();
              } catch {
                /* ignore */
              }
              return;
            }

            if (method === 0x02 && needsAuth) {
              upState.phase = "socks5-auth";
              upstreamSocket.write(
                buildUpstreamSocks5AuthRequest(
                  upstream.auth!.username,
                  upstream.auth!.password,
                ),
              );
              return;
            }

            if (method === 0x00) {
              upState.phase = "socks5-connect";
              upstreamSocket.write(
                buildUpstreamSocks5ConnectRequest(targetHost, targetPort),
              );
              return;
            }

            if (method === 0xff) {
              onFailure(
                "SOCKS5 upstream handshake failed: no acceptable auth method",
              );
              try {
                upstreamSocket.end();
              } catch {
                /* ignore */
              }
              return;
            }

            onFailure(
              `SOCKS5 upstream handshake failed: unexpected method 0x${method.toString(16)}`,
            );
            try {
              upstreamSocket.end();
            } catch {
              /* ignore */
            }
            return;
          }

          if (upState.phase === "socks5-auth") {
            if (upState.buffer.length < 2) return;

            const authVersion = upState.buffer[0];
            const authStatus = upState.buffer[1];
            upState.buffer = upState.buffer.subarray(2);

            if (authVersion !== 0x01 || authStatus !== 0x00) {
              onFailure(
                `SOCKS5 upstream authentication failed: status 0x${authStatus.toString(16)}`,
              );
              try {
                upstreamSocket.end();
              } catch {
                /* ignore */
              }
              return;
            }

            upState.phase = "socks5-connect";
            upstreamSocket.write(
              buildUpstreamSocks5ConnectRequest(targetHost, targetPort),
            );
            return;
          }

          if (upState.phase === "socks5-connect") {
            if (upState.buffer.length < 4) return;

            const rep = upState.buffer[1];
            const atyp = upState.buffer[3];

            let expectedLen = 4 + 2; // header + port
            if (atyp === 0x01) {
              expectedLen += 4;
            } else if (atyp === 0x03) {
              if (upState.buffer.length < 5) return;
              expectedLen += 1 + upState.buffer[4];
            } else if (atyp === 0x04) {
              expectedLen += 16;
            }

            if (upState.buffer.length < expectedLen) return;

            upState.buffer = upState.buffer.subarray(expectedLen);

            if (rep !== 0x00) {
              const reasons: Record<number, string> = {
                0x01: "general SOCKS server failure",
                0x02: "connection not allowed by ruleset",
                0x03: "network unreachable",
                0x04: "host unreachable",
                0x05: "connection refused",
                0x06: "TTL expired",
                0x07: "command not supported",
                0x08: "address type not supported",
              };
              onFailure(
                `SOCKS5 upstream CONNECT failed: ${reasons[rep] ?? `unknown error 0x${rep.toString(16)}`}`,
              );
              try {
                upstreamSocket.end();
              } catch {
                /* ignore */
              }
              return;
            }

            // SOCKS5 upstream tunnel established
            upState.phase = "tunneling";
            upState.clientState.phase = "tunneling";

            // Send SOCKS5 success reply to the original client
            upState.clientState.clientSocket.write(
              buildSocks5Reply(SOCKS5_REP_SUCCESS),
            );
            logRequest(upState.clientState, deps, SOCKS5_REP_SUCCESS);

            // Forward any remaining buffered data from upstream
            if (upState.buffer.length > 0) {
              upState.clientState.bytesDown += upState.buffer.byteLength;
              upState.clientState.clientSocket.write(upState.buffer);
              upState.buffer = Buffer.alloc(0);
            }

            // Forward any buffered client data
            if (upState.clientState.buffer.length > 0) {
              upState.clientState.bytesUp +=
                upState.clientState.buffer.byteLength;
              upstreamSocket.write(upState.clientState.buffer);
              upState.clientState.buffer = Buffer.alloc(0);
            }
            return;
          }

          // Tunneling: relay data to client
          upState.clientState.bytesDown += data.byteLength;
          try {
            upState.clientState.clientSocket.write(data);
          } catch {
            /* client gone */
          }
        },

        close(upstreamSocket) {
          const upState = upstreamSocket.data;
          if (upState.clientState.phase !== "closed") {
            try {
              upState.clientState.clientSocket.end();
            } catch {
              /* ignore */
            }
            cleanupConnection(upState.clientState, deps);
          }
        },

        error(upstreamSocket, error) {
          clearTimeout(timeout);
          const upState = upstreamSocket.data;
          if (
            upState.phase === "socks5-greeting" ||
            upState.phase === "socks5-auth" ||
            upState.phase === "socks5-connect" ||
            upState.phase === "connecting"
          ) {
            onFailure(error.message);
          } else {
            deps.logger.error(
              "connection",
              `SOCKS5 upstream error (SOCKS5 server): ${error.message}`,
              {
                connection_id: upState.clientState.id,
                upstream: upstream.name,
              },
            );
            if (upState.clientState.phase !== "closed") {
              try {
                upState.clientState.clientSocket.end();
              } catch {
                /* ignore */
              }
              cleanupConnection(upState.clientState, deps);
            }
          }
        },

        drain() {},
      },
      data: {
        clientState: state,
        phase: "connecting",
        buffer: Buffer.alloc(0),
        connectResponseBuffer: Buffer.alloc(0),
      } as UpstreamSocketState,
    });
  } catch (err) {
    clearTimeout(timeout);
    onFailure(err instanceof Error ? err.message : String(err));
  }
}

// ============================================================================
// Connection Tracking, Logging, and Cleanup
// ============================================================================

function trackConnection(
  state: ClientState,
  deps: SOCKS5ProxyDependencies,
): void {
  const conn: ActiveConnection = {
    id: state.id,
    clientAddr: state.clientSocket.remoteAddress ?? "unknown",
    targetHost: state.targetHost,
    targetPort: state.targetPort,
    protocol: "socks5",
    upstream: state.upstreamName !== "direct" ? state.upstreamName : undefined,
    startTime: state.startTime,
  };
  deps.connectionManager.track(conn);
  deps.connectionManager.onClose(state.id, () => {
    try {
      state.clientSocket.end();
    } catch {
      /* ignore */
    }
    if (state.upstreamSocket) {
      try {
        state.upstreamSocket.end();
      } catch {
        /* ignore */
      }
    }
  });
}

function logRequest(
  state: ClientState,
  deps: SOCKS5ProxyDependencies,
  socks5ReplyCode: number,
): void {
  const target = `${state.targetHost}:${state.targetPort}`;

  const entry: RequestLogEntry = {
    timestamp: new Date().toISOString(),
    level: socks5ReplyCode !== SOCKS5_REP_SUCCESS ? "error" : "info",
    event: "request",
    message: `SOCKS5 CONNECT ${target}`,
    method: "SOCKS5-CONNECT",
    target,
    rule: state.ruleName,
    action: state.action as "proxy" | "direct" | "reject",
    status: socks5ReplyCode,
    upstream: state.upstreamName !== "direct" ? state.upstreamName : undefined,
  };

  deps.logger.logRequest(entry);
}

function cleanupConnection(
  state: ClientState,
  deps: SOCKS5ProxyDependencies,
): void {
  if (state.phase === "closed") return;
  state.phase = "closed";

  // Record traffic stats
  deps.connectionStats.recordTraffic(
    state.upstreamName,
    state.bytesUp,
    state.bytesDown,
  );
  deps.connectionStats.recordRequest(state.upstreamName, true);

  // Release connection tracking
  deps.connectionManager.release(state.id);

  // Close upstream socket if still open
  if (state.upstreamSocket) {
    try {
      state.upstreamSocket.end();
    } catch {
      /* ignore */
    }
    state.upstreamSocket = null;
  }
}
