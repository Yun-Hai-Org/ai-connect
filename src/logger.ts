// ============================================================================
// AI-Connect - Structured Logger
// Implements structured JSON logging with file output, cleanup, and SSE events
// ============================================================================

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { LogEntry, RequestLogEntry, SSELogEvent } from "./types.ts";
import { sanitizeUrl } from "./sanitize.ts";

// --- Log Level Ordering ---

type LogLevel = "info" | "warn" | "error";

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  info: 0,
  warn: 1,
  error: 2,
};

// --- SSE Subscriber Types ---

export interface SSESubscriber {
  id: string;
  callback: (event: SSELogEvent) => void;
}

// --- Logger Configuration ---

export interface LoggerOptions {
  level: LogLevel;
  filePath?: string; // If set, write JSON lines to this file (daemon mode)
  retentionHours?: number; // Default: 2
}

// --- Cleanup Timer Interval ---

const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

// --- StructuredLogger Implementation ---

export class StructuredLogger {
  private level: LogLevel;
  private filePath: string | undefined;
  private retentionHours: number;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private subscribers: Map<string, SSESubscriber> = new Map();
  private sseIdCounter = 0;

  constructor(options: LoggerOptions) {
    this.level = options.level;
    this.filePath = options.filePath;
    this.retentionHours = options.retentionHours ?? 2;
  }

  // --- Public Logging Methods ---

  info(event: string, message: string, context?: Record<string, unknown>): void {
    this.log("info", event, message, context);
  }

  warn(event: string, message: string, context?: Record<string, unknown>): void {
    this.log("warn", event, message, context);
  }

  error(event: string, message: string, context?: Record<string, unknown>): void {
    this.log("error", event, message, context);
  }

  logRequest(entry: RequestLogEntry): void {
    if (!this.shouldLog(entry.level)) return;

    const line = this.sanitizeLine(JSON.stringify(entry));
    this.writeOutput(line);
    this.writeToFile(line);
    this.emitSSEEvent(entry);
  }

  // --- Cleanup Timer ---

  startCleanupTimer(retentionHours?: number): void {
    if (retentionHours !== undefined) {
      this.retentionHours = retentionHours;
    }

    // Clear any existing timer
    this.stopCleanupTimer();

    this.cleanupTimer = setInterval(() => {
      this.cleanupLogFile();
    }, CLEANUP_INTERVAL_MS);

    // Allow the process to exit even if the timer is still running
    if (this.cleanupTimer && typeof this.cleanupTimer === "object" && "unref" in this.cleanupTimer) {
      (this.cleanupTimer as NodeJS.Timeout).unref();
    }
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  // --- SSE Event Subscriber Management ---

  subscribe(callback: (event: SSELogEvent) => void): string {
    const id = `sse-${++this.sseIdCounter}`;
    this.subscribers.set(id, { id, callback });
    return id;
  }

  unsubscribe(id: string): void {
    this.subscribers.delete(id);
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  // --- Accessors ---

  getLevel(): LogLevel {
    return this.level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getFilePath(): string | undefined {
    return this.filePath;
  }

  setFilePath(filePath: string | undefined): void {
    this.filePath = filePath;
  }

  // --- Internal Methods ---

  private log(level: LogLevel, event: string, message: string, context?: Record<string, unknown>): void {
    if (!this.shouldLog(level)) return;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      message: sanitizeUrl(message),
      ...context,
    };

    const line = this.sanitizeLine(JSON.stringify(entry));
    this.writeOutput(line);
    this.writeToFile(line);
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.level];
  }

  private writeOutput(line: string): void {
    console.log(line);
  }

  /**
   * Sanitize a JSON log line by masking any embedded URL credentials.
   * Matches patterns like https://user:pass@host and replaces with https://***:***@host
   */
  private sanitizeLine(line: string): string {
    return line.replace(
      /(?:https?|socks5):\/\/[^:]+:[^@]+@/g,
      (match) => {
        const scheme = match.substring(0, match.indexOf("://") + 3);
        return `${scheme}***:***@`;
      },
    );
  }

  private writeToFile(line: string): void {
    if (!this.filePath) return;

    try {
      // Ensure the directory exists before writing
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, line + "\n");
    } catch {
      // If file write fails, silently continue (log to stdout still works)
    }
  }

  private async cleanupLogFile(): Promise<void> {
    if (!this.filePath) return;

    try {
      const file = Bun.file(this.filePath);
      if (!(await file.exists())) return;

      const content = await file.text();
      if (!content.trim()) return;

      const cutoff = Date.now() - this.retentionHours * 60 * 60 * 1000;
      const lines = content.split("\n").filter((line) => {
        if (!line.trim()) return false;
        try {
          const entry = JSON.parse(line) as LogEntry;
          const entryTime = new Date(entry.timestamp).getTime();
          return entryTime >= cutoff;
        } catch {
          // Keep lines that can't be parsed (defensive)
          return true;
        }
      });

      await Bun.write(this.filePath, lines.length > 0 ? lines.join("\n") + "\n" : "");
    } catch {
      // If cleanup fails, silently continue
    }
  }

  private emitSSEEvent(entry: RequestLogEntry): void {
    if (this.subscribers.size === 0) return;

    const sseEvent: SSELogEvent = {
      id: `log-${Date.now()}-${++this.sseIdCounter}`,
      timestamp: entry.timestamp,
      method: entry.method,
      target: entry.target,
      rule: entry.rule,
      action: entry.action,
      upstream: entry.upstream as string | undefined,
      status: entry.status,
      duration_ms: entry.duration_ms as number | undefined,
    };

    for (const subscriber of this.subscribers.values()) {
      try {
        subscriber.callback(sseEvent);
      } catch {
        // If a subscriber callback fails, remove it
        this.subscribers.delete(subscriber.id);
      }
    }
  }
}
