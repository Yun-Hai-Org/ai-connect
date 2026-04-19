// ============================================================================
// ConnectionStats - Tracks request counts and traffic per upstream
// ============================================================================

import type { ConnectionStatsSnapshot, UpstreamStats } from "./types.ts";

/**
 * ConnectionStats interface for recording proxy request statistics
 * and traffic data, aggregated globally and per upstream.
 */
export interface ConnectionStats {
  recordRequest(upstream: string, success: boolean): void;
  recordTraffic(upstream: string, bytesUp: number, bytesDown: number): void;
  getSnapshot(): ConnectionStatsSnapshot;
  reset(): void;
}

/**
 * Internal mutable stats bucket used for accumulation.
 */
interface StatsBucket {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  bytesUpstream: number;
  bytesDownstream: number;
}

function createBucket(): StatsBucket {
  return {
    totalRequests: 0,
    successRequests: 0,
    failedRequests: 0,
    bytesUpstream: 0,
    bytesDownstream: 0,
  };
}

function bucketToUpstreamStats(bucket: StatsBucket): UpstreamStats {
  return {
    totalRequests: bucket.totalRequests,
    successRequests: bucket.successRequests,
    failedRequests: bucket.failedRequests,
    bytesUpstream: bucket.bytesUpstream,
    bytesDownstream: bucket.bytesDownstream,
  };
}

/**
 * Creates a new ConnectionStats instance.
 *
 * Statistics are held in memory only and reset on process restart.
 * The ConnectionManager calls `recordRequest` and `recordTraffic`
 * after each completed request. The WebUI reads snapshots via
 * `getSnapshot()`.
 */
export function createConnectionStats(): ConnectionStats {
  const byUpstream = new Map<string, StatsBucket>();

  function getOrCreateBucket(upstream: string): StatsBucket {
    let bucket = byUpstream.get(upstream);
    if (!bucket) {
      bucket = createBucket();
      byUpstream.set(upstream, bucket);
    }
    return bucket;
  }

  return {
    /**
     * Record a completed request for the given upstream.
     * @param upstream - Upstream name or "direct" for direct connections.
     * @param success  - Whether the request completed successfully.
     */
    recordRequest(upstream: string, success: boolean): void {
      const bucket = getOrCreateBucket(upstream);
      bucket.totalRequests++;
      if (success) {
        bucket.successRequests++;
      } else {
        bucket.failedRequests++;
      }
    },

    /**
     * Record traffic bytes for the given upstream.
     * @param upstream  - Upstream name or "direct" for direct connections.
     * @param bytesUp   - Bytes sent upstream.
     * @param bytesDown - Bytes received downstream.
     */
    recordTraffic(upstream: string, bytesUp: number, bytesDown: number): void {
      const bucket = getOrCreateBucket(upstream);
      bucket.bytesUpstream += bytesUp;
      bucket.bytesDownstream += bytesDown;
    },

    /**
     * Return an aggregated snapshot of all statistics.
     * Includes global totals and a per-upstream breakdown.
     */
    getSnapshot(): ConnectionStatsSnapshot {
      let totalRequests = 0;
      let successRequests = 0;
      let failedRequests = 0;
      let bytesUpstream = 0;
      let bytesDownstream = 0;
      const perUpstream: Record<string, UpstreamStats> = {};

      for (const [name, bucket] of byUpstream) {
        totalRequests += bucket.totalRequests;
        successRequests += bucket.successRequests;
        failedRequests += bucket.failedRequests;
        bytesUpstream += bucket.bytesUpstream;
        bytesDownstream += bucket.bytesDownstream;
        perUpstream[name] = bucketToUpstreamStats(bucket);
      }

      return {
        totalRequests,
        successRequests,
        failedRequests,
        bytesUpstream,
        bytesDownstream,
        byUpstream: perUpstream,
      };
    },

    /**
     * Clear all accumulated statistics.
     */
    reset(): void {
      byUpstream.clear();
    },
  };
}
