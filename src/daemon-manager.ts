// ============================================================================
// AI-Connect - Daemon Manager
// Implements daemon process lifecycle: start, stop, status
// Uses Bun.spawn with detached mode for background process management
// ============================================================================

import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { DaemonStatus } from "./types.ts";

// --- DaemonManager Configuration ---

export interface DaemonManagerOptions {
  pidFile: string;   // Path to PID file (default: ./ai-connect.pid)
  logFile: string;   // Path to log file (default: ./logs/ai-connect.log)
}

const DEFAULT_OPTIONS: DaemonManagerOptions = {
  pidFile: "./ai-connect.pid",
  logFile: "./logs/ai-connect.log",
};

// --- DaemonManager Implementation ---

export class DaemonManager {
  private pidFile: string;
  private logFile: string;

  constructor(options?: Partial<DaemonManagerOptions>) {
    this.pidFile = options?.pidFile ?? DEFAULT_OPTIONS.pidFile;
    this.logFile = options?.logFile ?? DEFAULT_OPTIONS.logFile;
  }

  /**
   * Start the proxy server as a detached background process.
   * Spawns a new Bun process with the main entry point, writes PID to file,
   * and redirects stdout/stderr to the log file.
   */
  async start(args: string[]): Promise<void> {
    // Check if already running
    const currentStatus = await this.status();
    if (currentStatus.running) {
      throw new Error(
        `代理服务已在运行 (PID: ${currentStatus.pid})。如需重启，请先执行 stop 命令。`
      );
    }

    // Clean up stale PID file if process is not running
    if (existsSync(this.pidFile)) {
      try {
        unlinkSync(this.pidFile);
      } catch {
        // Ignore cleanup errors
      }
    }

    // Ensure log file directory exists
    const logDir = dirname(this.logFile);
    mkdirSync(logDir, { recursive: true });

    // Filter out --daemon flag from args to prevent recursive daemon spawning
    const filteredArgs = args.filter((arg) => arg !== "--daemon");

    // Open log file as Bun.file for output redirection
    const logFile = Bun.file(this.logFile);

    // Spawn detached child process using Bun.spawn
    const child = Bun.spawn(["bun", "run", "src/index.ts", ...filteredArgs], {
      stdout: logFile,
      stderr: logFile,
      stdin: "ignore",
    });

    const pid = child.pid;

    // Unref the child process so the parent can exit
    child.unref();

    // Write PID to file
    await this.writePidFile(pid);
  }

  /**
   * Stop the running daemon process.
   * Reads PID from file, sends SIGTERM, waits briefly, then cleans up PID file.
   */
  async stop(): Promise<void> {
    const pid = await this.readPidFile();

    if (pid === null) {
      throw new Error("代理服务未在运行 (PID 文件不存在)");
    }

    // Check if process is actually alive
    if (!this.isProcessAlive(pid)) {
      // Process is gone, clean up stale PID file
      this.removePidFile();
      throw new Error(`进程 ${pid} 已不存在，已清理 PID 文件`);
    }

    // Send SIGTERM to gracefully stop the process
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === "ESRCH") {
        this.removePidFile();
        throw new Error(`进程 ${pid} 不存在，已清理 PID 文件`);
      }
      throw new Error(`无法停止进程 ${pid}: ${error.message}`);
    }

    // Wait briefly for the process to terminate
    await this.waitForProcessExit(pid, 5000);

    // Clean up PID file
    this.removePidFile();
  }

  /**
   * Get the current daemon status.
   * Reads PID file, checks if process is alive, returns DaemonStatus.
   */
  async status(): Promise<DaemonStatus> {
    const pid = await this.readPidFile();

    if (pid === null) {
      return { running: false };
    }

    // Check if process is alive using signal 0
    const alive = this.isProcessAlive(pid);

    if (!alive) {
      return { running: false, pid };
    }

    // Calculate uptime from PID file modification time
    let uptime: number | undefined;
    try {
      const file = Bun.file(this.pidFile);
      const stat = await file.stat();
      if (stat) {
        const uptimeMs = Date.now() - stat.mtime.getTime();
        uptime = Math.floor(uptimeMs / 1000);
      }
    } catch {
      // Ignore stat errors
    }

    return {
      running: true,
      pid,
      uptime,
    };
  }

  // --- PID File Management ---

  /**
   * Read PID from the PID file.
   * Returns null if file doesn't exist or contains invalid content.
   */
  private async readPidFile(): Promise<number | null> {
    try {
      const file = Bun.file(this.pidFile);
      if (!(await file.exists())) {
        return null;
      }

      const content = (await file.text()).trim();
      const pid = parseInt(content, 10);

      if (isNaN(pid) || pid <= 0) {
        return null;
      }

      return pid;
    } catch {
      return null;
    }
  }

  /**
   * Write PID to the PID file.
   */
  private async writePidFile(pid: number): Promise<void> {
    const pidDir = dirname(this.pidFile);
    mkdirSync(pidDir, { recursive: true });
    await Bun.write(this.pidFile, String(pid));
  }

  /**
   * Remove the PID file.
   */
  private removePidFile(): void {
    try {
      if (existsSync(this.pidFile)) {
        unlinkSync(this.pidFile);
      }
    } catch {
      // Ignore removal errors
    }
  }

  // --- Process Utilities ---

  /**
   * Check if a process with the given PID is alive.
   * Uses process.kill(pid, 0) which checks existence without sending a signal.
   */
  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Wait for a process to exit, polling at intervals.
   * Returns when the process exits or timeout is reached.
   */
  private async waitForProcessExit(
    pid: number,
    timeoutMs: number
  ): Promise<void> {
    const pollInterval = 100; // ms
    const maxAttempts = Math.ceil(timeoutMs / pollInterval);

    for (let i = 0; i < maxAttempts; i++) {
      if (!this.isProcessAlive(pid)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
    // Timeout reached — process may still be running, but we proceed with cleanup
  }

  // --- Accessors ---

  getPidFile(): string {
    return this.pidFile;
  }

  getLogFile(): string {
    return this.logFile;
  }
}
