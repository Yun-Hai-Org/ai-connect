// ============================================================================
// UpstreamPool - Manages upstream proxy entries and health status
// ============================================================================

import type { UpstreamEntry, UpstreamState, UpstreamStatus } from "./types";

/**
 * UpstreamPool manages a collection of upstream proxy entries,
 * tracks their health status, and provides healthy upstream selection
 * with fallback chain support.
 */
export class UpstreamPool {
  private states: Map<string, UpstreamState> = new Map();
  private orderedNames: string[] = [];

  constructor(entries: UpstreamEntry[]) {
    for (const entry of entries) {
      const state: UpstreamState = {
        entry,
        status: "unknown",
        lastCheck: null,
      };
      this.states.set(entry.name, state);
      this.orderedNames.push(entry.name);
    }
  }

  /**
   * Get the upstream state by name.
   */
  getUpstream(name: string): UpstreamState | undefined {
    return this.states.get(name);
  }

  /**
   * Get a healthy upstream, with fallback chain support.
   *
   * Logic:
   * 1. If no name is provided and the pool has entries, use the first defined upstream.
   * 2. Try the named upstream first — return it if healthy or unknown.
   * 3. If the named upstream is unhealthy, try each entry in the fallback chain in order.
   * 4. Skip unhealthy upstreams; return the first healthy or unknown one.
   * 5. Return null if all candidates are unhealthy.
   */
  getHealthyUpstream(
    name?: string,
    fallbackChain?: string[]
  ): UpstreamState | null {
    // If no name specified, use the first defined upstream as default (Req 17.7)
    const targetName = name ?? this.orderedNames[0];
    if (!targetName) {
      return null;
    }

    // Try the primary upstream
    const primary = this.states.get(targetName);
    if (primary && primary.status !== "unhealthy") {
      return primary;
    }

    // Try fallback chain in order
    if (fallbackChain) {
      for (const fallbackName of fallbackChain) {
        const fallback = this.states.get(fallbackName);
        if (fallback && fallback.status !== "unhealthy") {
          return fallback;
        }
      }
    }

    // If primary is unhealthy and no fallback chain specified (or all fallbacks unhealthy),
    // try any other healthy upstream as last resort
    for (const name of this.orderedNames) {
      if (name === targetName) continue; // Skip the primary we already checked
      const state = this.states.get(name);
      if (state && state.status !== "unhealthy") {
        return state;
      }
    }

    // All candidates are unhealthy or not found
    return null;
  }

  /**
   * Update the health status of an upstream by name.
   */
  updateStatus(
    name: string,
    status: UpstreamStatus,
    lastError?: string
  ): void {
    const state = this.states.get(name);
    if (state) {
      state.status = status;
      state.lastCheck = new Date();
      if (lastError !== undefined) {
        state.lastError = lastError;
      } else if (status === "healthy") {
        // Clear last error when upstream becomes healthy
        state.lastError = undefined;
      }
    }
  }

  /**
   * Get all upstream states in their original definition order.
   */
  getAllStates(): UpstreamState[] {
    return this.orderedNames
      .map((name) => this.states.get(name))
      .filter((state): state is UpstreamState => state !== undefined);
  }
}
