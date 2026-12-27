import { registerConfiguredDepositAdapters } from "../deposits/providers/register-configured";
import { registerConfiguredExternalTransferAdapters } from "../transaction/providers/register-external-transfer";
import { reconcileStuckExternalTransfers } from "../transaction/services/external-beneficiary-transfer.service";
import { recoverPendingMonitoringEvents, recoverStuckMonitoringEvents } from "../monitoring/services/monitoring-processing.service";
import { sweepTransactionsForMonitoring } from "../monitoring/services/monitoring-event.service";
import { Worker, type Job } from "bullmq";
import { prisma } from "../config/prisma";
import { env } from "../config/env";
import { createBullMqConnection } from "./connection";
import {
  BACKGROUND_QUEUE_NAME,
  closeBackgroundQueue,
  scheduleDailyReport,
} from "./queues";
import {
  handleGenerateReport,
  handleProcessAuditEvent,
  handleRiskAnalysis,
  handleMonitorTransaction,
  handleProcessMonitoringEvent,
  handleSendEmail,
  handleSendNotification,
  handleSendNotificationEvent,
} from "./handlers";
import type {
  BackgroundJobData,
  BackgroundJobName,
  NotificationEventPayload,
  ReportJobPayload,
  TransferCommittedPayload,
  MonitoringEventJobPayload,
} from "./types";
import { isNotificationEventPayload, isTransferCommittedPayload } from "./types";
import { logger } from "../observability/logger";
import { recordQueueFailure } from "../observability/metrics";
import { runDepositReconciliation } from "../deposits/services/deposit.reconciliation.service";
import { expirePendingWithdrawals } from "../admin/services/withdrawal.service";

let workerConnection: ReturnType<typeof createBullMqConnection> | null = null;
let worker: Worker<BackgroundJobData, void, BackgroundJobName> | null = null;

const createWorker = (): Worker<BackgroundJobData, void, BackgroundJobName> => {
  workerConnection = createBullMqConnection();
  return new Worker<BackgroundJobData, void, BackgroundJobName>(
    BACKGROUND_QUEUE_NAME,
    async (job: Job<BackgroundJobData, void, BackgroundJobName>) => {
      console.info("[background-worker] job started", {
        jobId: job.id, name: job.name, attemptsMade: job.attemptsMade,
      });
      if (job.name === "generate-report") {
        await handleGenerateReport(job.data as ReportJobPayload, job.timestamp);
      } else if (job.name === "process-monitoring-event") {
        await handleProcessMonitoringEvent(job.data as MonitoringEventJobPayload);
      } else if (job.name === "send-notification-event") {
        if (!isNotificationEventPayload(job.data)) {
          throw new Error(`Invalid notification-event payload for job ${job.name}`);
        }
        await handleSendNotificationEvent(job.data as NotificationEventPayload);
      } else {
        if (!isTransferCommittedPayload(job.data)) throw new Error(`Invalid payload for job ${job.name}`);
        const payload = job.data as TransferCommittedPayload;
        switch (job.name) {
          case "send-email": await handleSendEmail(payload); break;
          case "send-notification": await handleSendNotification(payload); break;
          case "process-audit-event": await handleProcessAuditEvent(payload); break;
          case "risk-analysis": await handleRiskAnalysis(payload); break;
          case "monitor-transaction": await handleMonitorTransaction(payload); break;
          default: { const exhaustive: never = job.name; throw new Error(`Unsupported background job: ${exhaustive}`); }
        }
      }
      console.info("[background-worker] job completed", { jobId: job.id, name: job.name });
    },
    { connection: workerConnection, concurrency: 5 },
  );
};

let depositReconciliationTimer: NodeJS.Timeout | null = null;
let withdrawalExpiryTimer: NodeJS.Timeout | null = null;
let stuckWorkTimer: NodeJS.Timeout | null = null;
let monitoringSweepTimer: NodeJS.Timeout | null = null;
let monitoringSweepRunning = false;
let shuttingDown = false;

const recoverStuckWork = async (): Promise<void> => {
  const tasks = [
    ["external_transfer", reconcileStuckExternalTransfers],
    ["monitoring", recoverStuckMonitoringEvents],
    ["monitoring_pending", recoverPendingMonitoringEvents],
  ] as const;
  for (const [name, task] of tasks) {
    try {
      const count = await task();
      if (count > 0) logger.info(`${name}.recovery.completed`, { count });
    } catch (error) {
      logger.error(`${name}.recovery.failed`, {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
};
const sweepMonitoring = async (): Promise<void> => {
  if (monitoringSweepRunning) return;
  monitoringSweepRunning = true;
  try {
    const count = await sweepTransactionsForMonitoring();
    if (count > 0) logger.info("monitoring.sweep.completed", { count });
  } catch (error) {
    logger.error("monitoring.sweep.failed", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  } finally {
    monitoringSweepRunning = false;
  }
};

const shutdownWorker = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[background-worker] ${signal} received; closing worker`);
  const errors: unknown[] = [];
  const cleanup = async (label: string, action: () => Promise<unknown>) => {
    try { await action(); } catch (error) { errors.push(error); console.error(`[background-worker] ${label} cleanup failed`, error); }
  };
  if (depositReconciliationTimer) {
    clearInterval(depositReconciliationTimer);
    depositReconciliationTimer = null;
  }
  if (stuckWorkTimer) {
    clearInterval(stuckWorkTimer);
    stuckWorkTimer = null;
  }
  if (monitoringSweepTimer) {
    clearInterval(monitoringSweepTimer);
    monitoringSweepTimer = null;
  }
  if (worker) await cleanup("worker", () => worker!.close());
  if (workerConnection && workerConnection.status !== "end") await cleanup("worker Redis", () => workerConnection!.quit());
  await cleanup("queue", () => closeBackgroundQueue());
  await cleanup("Prisma", () => prisma.$disconnect());
  if (errors.length) {
    console.error("[background-worker] shutdown completed with cleanup errors", errors);
    process.exitCode = 1;
  } else {
    console.info("[background-worker] shutdown complete");
  }
};

process.once("SIGTERM", () => void shutdownWorker("SIGTERM"));
process.once("SIGINT", () => void shutdownWorker("SIGINT"));

const start = async (): Promise<void> => {
  // Do not construct the Worker until Prisma is connected: BullMQ may start
  // consuming as soon as the Worker instance is created.
  // The sweeps below call providers, so the worker needs the adapters too.
  registerConfiguredDepositAdapters();
  registerConfiguredExternalTransferAdapters();
  await prisma.$connect();
  if (shuttingDown) return;
  worker = createWorker();
  worker.on("failed", (job, error) => {
    const configuredAttempts = job?.opts.attempts ?? 1;
    const finalFailure = !job || job.attemptsMade >= configuredAttempts;
    if (finalFailure) recordQueueFailure();
    logger.error("background.job.failed", {
      jobId: job?.id,
      jobName: job?.name,
      attemptsMade: job?.attemptsMade,
      finalFailure,
      errorName: error.name,
      errorMessage: process.env.NODE_ENV === "production" ? undefined : error.message,
    });
  });
  worker.on("error", (error) => logger.error("background.worker.error", {
    errorName: error.name,
    errorMessage: process.env.NODE_ENV === "production" ? undefined : error.message,
  }));
  await worker.waitUntilReady();
  if (shuttingDown) return;
  await scheduleDailyReport();
  // Deposit expiry and provider settlement matching run in the worker process.
  // This sweep is idempotent and never credits customer balances.
  depositReconciliationTimer = setInterval(() => {
    void runDepositReconciliation().catch((error: unknown) => {
      logger.error("deposit.reconciliation.failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage: process.env.NODE_ENV === "production" ? undefined : String(error),
      });
    });
  }, 5 * 60 * 1000);
  depositReconciliationTimer.unref();
  stuckWorkTimer = setInterval(() => void recoverStuckWork(), 60 * 1000);
  stuckWorkTimer.unref();
  void recoverStuckWork();
  monitoringSweepTimer = setInterval(() => void sweepMonitoring(), env.monitoring.sweepSeconds * 1000);
  monitoringSweepTimer.unref();
  void sweepMonitoring();
  // Release expired withdrawal holds every minute. The DB sweep uses row
  // locks and conditional status transitions, so multiple worker replicas
  // can safely execute it concurrently.
  withdrawalExpiryTimer = setInterval(() => {
    void expirePendingWithdrawals().then((count) => {
      if (count > 0) logger.info("withdrawal.expiry.completed", { expiredCount: count });
    }).catch((error: unknown) => {
      logger.error("withdrawal.expiry.failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage: process.env.NODE_ENV === "production" ? undefined : String(error),
      });
    });
  }, 60 * 1000);
  withdrawalExpiryTimer.unref();
  void expirePendingWithdrawals().then((count) => {
    if (count > 0) logger.info("withdrawal.expiry.initial_completed", { expiredCount: count });
  }).catch((error: unknown) => {
    logger.error("withdrawal.expiry.initial_failed", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  });
  void runDepositReconciliation().catch((error: unknown) => {
    logger.error("deposit.reconciliation.initial_failed", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  });
  console.info("[background-worker] ready", { queue: BACKGROUND_QUEUE_NAME, concurrency: 5, dailyReportCron: env.backgroundJobs.dailyReportCron });
};

void start().catch(async (error: unknown) => {
  console.error("[background-worker] startup failed", error);
  await shutdownWorker("startup failure");
  process.exitCode = 1;
});
