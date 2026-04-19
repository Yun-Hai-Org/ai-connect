// ============================================================================
// AI-Connect Core Type Definitions
// ============================================================================

// --- Configuration Types ---

export interface AppConfig {
  listen: {
    http: { host: string; port: number };    // Default: 127.0.0.1:1080
    socks5: { host: string; port: number };  // Default: 127.0.0.1:1081
  };
  upstream?: string;           // Single upstream proxy URL or "auto"
  upstreams?: UpstreamEntry[]; // Multi-upstream proxy pool
  pac?: string;                // PAC URL
  pac_refresh_interval?: number; // PAC refresh interval in seconds, default 3600
  auth?: { username: string; password: string };
  rules: RoutingRule[];
  default_action: "proxy" | "direct" | "reject";
  daemon?: {
    log_file: string;   // Default: ./logs/ai-connect.log
    pid_file: string;   // Default: ./ai-connect.pid
  };
  log: {
    level: "info" | "warn" | "error";
    retention_hours: number;  // Default: 2
  };
  system_proxy?: {
    bypass: string[];   // Bypass list
  };
  health_check?: {
    enabled: boolean;
    interval: number;   // Seconds, default 60
    timeout: number;    // Seconds, default 5
  };
  webui?: {
    port: number;       // Default: 8080
  };
}

export interface CLIArgs {
  command?: string;          // Subcommand: stop, status, guide, proxy, config
  subcommand?: string;       // e.g., "on"/"off" for proxy, "check" for config
  config?: string;           // --config <path>
  port?: number;             // --port <number>
  socksPort?: number;        // --socks-port <number>
  upstream?: string;         // --upstream <url>
  daemon?: boolean;          // --daemon
  systemProxy?: boolean;     // --system-proxy
  logLevel?: "info" | "warn" | "error"; // --log-level <level>
  help?: boolean;            // --help
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

// --- Routing Types ---

export interface RoutingRule {
  name?: string;
  match: string;          // Domain wildcard, IP, or CIDR
  action: "proxy" | "direct" | "reject";
  upstream?: string;      // Reference to upstream name
  fallback?: string[];    // Failover chain
}

export interface RouteMatch {
  rule: RoutingRule | null;  // null = default rule used
  action: "proxy" | "direct" | "reject";
  upstreamName?: string;
  fallbackChain?: string[];
}

export interface CompiledRule {
  name: string;
  matcher: (host: string) => boolean;  // Compiled match function
  action: "proxy" | "direct" | "reject";
  upstreamName?: string;
  fallbackChain?: string[];
}

// --- Upstream Types ---

export interface UpstreamEntry {
  name: string;
  url: string;  // Supports https://, http://, socks5:// protocols
  auth?: { username: string; password: string };
  protocol: "https" | "http" | "socks5";  // Auto-parsed from URL scheme
}

export type UpstreamStatus = "healthy" | "unhealthy" | "unknown";

export interface UpstreamState {
  entry: UpstreamEntry;
  status: UpstreamStatus;
  lastCheck: Date | null;
  lastError?: string;
}

// --- Connection Types ---

export interface ActiveConnection {
  id: string;
  clientAddr: string;
  targetHost: string;
  targetPort: number;
  protocol: "http" | "https-tunnel" | "socks5";
  upstream?: string;
  startTime: Date;
}

// --- Logging Types ---

export interface LogEntry {
  timestamp: string;    // ISO 8601
  level: "info" | "warn" | "error";
  event: string;
  message: string;
  [key: string]: unknown;  // Context fields
}

export interface RequestLogEntry extends LogEntry {
  method: string;
  target: string;
  rule: string;
  action: "proxy" | "direct" | "reject";
  status?: number;
}

// --- PAC Types ---

export interface PACDirective {
  type: "DIRECT" | "PROXY" | "SOCKS";
  host?: string;
  port?: number;
}

// --- SOCKS5 Protocol Types ---

export interface SOCKS5Greeting {
  version: 0x05;
  methods: number[];  // Supported auth methods
}

export interface SOCKS5Request {
  version: 0x05;
  command: 0x01 | 0x02 | 0x03;  // CONNECT | BIND | UDP
  addressType: 0x01 | 0x03 | 0x04;  // IPv4 | Domain | IPv6
  address: string;
  port: number;
}

// --- System Proxy Types ---

export interface ProxySnapshot {
  interface: string;
  http: { enabled: boolean; server: string; port: number };
  https: { enabled: boolean; server: string; port: number };
  socks: { enabled: boolean; server: string; port: number };
  bypass: string[];
}

// --- Daemon Types ---

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  ports?: { http: number; socks5: number };
  uptime?: number;  // Seconds
  upstreams?: Array<{ name: string; url: string; status: UpstreamStatus }>;
}

// --- Statistics Types ---

export interface ConnectionStatsSnapshot {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  bytesUpstream: number;    // Upstream bytes
  bytesDownstream: number;  // Downstream bytes
  byUpstream: Record<string, UpstreamStats>;  // Per-upstream stats
}

export interface UpstreamStats {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  bytesUpstream: number;
  bytesDownstream: number;
}

// --- WebUI API Types ---

export interface StatusResponse {
  running: boolean;
  uptime: number;           // Seconds
  listen: {
    http: { host: string; port: number };
    socks5: { host: string; port: number };
    webui: { host: string; port: number };
  };
  activeConnections: number;
  pid: number;
}

export interface SSELogEvent {
  id: string;               // Unique event ID
  timestamp: string;        // ISO 8601
  method: string;
  target: string;
  rule: string;
  action: "proxy" | "direct" | "reject";
  upstream?: string;
  status?: number;
  duration_ms?: number;
}
