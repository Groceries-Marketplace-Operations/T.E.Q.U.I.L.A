interface MonitorSummary {
  counts: { open: number; closed: number };
  closedByRejection?: number;
  lastVerified: string | null;
}

// Rejections are already included in the filtered closed count. A rejection
// on its own must be visible even when no direct status check has run.
export function monitorMetrics({ counts, closedByRejection = 0, lastVerified }: MonitorSummary) {
  const verifiedClosed = counts.closed - closedByRejection;
  return {
    verified: counts.open + verifiedClosed,
    verifiedClosed,
    rejected: closedByRejection,
    showClosed: !!lastVerified || closedByRejection > 0,
  };
}
