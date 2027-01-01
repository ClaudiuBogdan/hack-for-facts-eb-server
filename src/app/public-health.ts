/**
 * Public projection of the kernel health report (review X/F14).
 *
 * `/api/v1/health` and `/api/v1/ready` are unauthenticated. The kernel report
 * carries each dependency's raw error string (driver messages with host names,
 * TLS and pool details), which belongs in the log, not in a public body. The
 * public body keeps status + latency and a coded reason.
 */
import {
  publicServiceReason,
  type HealthReport,
  type PublicServiceReason,
  type ServiceStatus,
} from '../modules/shared/index.js';

import type { PoolCheck } from '../infra/database/readiness.js';

export interface PublicServiceStatus {
  readonly status: ServiceStatus['status'];
  readonly latencyMs?: number;
  readonly reason?: PublicServiceReason;
}

export interface PublicHealthReport {
  readonly overall: HealthReport['overall'];
  readonly postgres: PublicServiceStatus;
  readonly meilisearch: PublicServiceStatus;
  readonly opensearch: PublicServiceStatus;
  readonly synthetic: PublicServiceStatus;
}

const DEPENDENCIES = ['postgres', 'meilisearch', 'opensearch', 'synthetic'] as const;

export const publicServiceStatus = (s: ServiceStatus): PublicServiceStatus => {
  const reason = publicServiceReason(s);
  return {
    status: s.status,
    ...(s.latencyMs !== undefined && { latencyMs: s.latencyMs }),
    ...(reason !== undefined && { reason }),
  };
};

/** A pool of its own login, as `/api/v1/ready` shows it. */
export const publicPoolStatus = ({ ok, ms }: PoolCheck) => ({
  status: ok ? ('healthy' as const) : ('unhealthy' as const),
  latencyMs: ms,
});

/** The sanitized body plus the raw per-dependency errors for the log. */
export const publicHealthReport = (
  report: HealthReport
): {
  readonly publicReport: PublicHealthReport;
  readonly detail: readonly { readonly dependency: string; readonly error: string }[];
} => ({
  publicReport: {
    overall: report.overall,
    postgres: publicServiceStatus(report.postgres),
    meilisearch: publicServiceStatus(report.meilisearch),
    opensearch: publicServiceStatus(report.opensearch),
    synthetic: publicServiceStatus(report.synthetic),
  },
  detail: DEPENDENCIES.flatMap((dependency) => {
    const s = report[dependency];
    return s.status === 'error' && s.error !== undefined && s.error !== ''
      ? [{ dependency, error: s.error }]
      : [];
  }),
});
