import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
const db = prisma as any;

const SAMPLE = 5000;
const percentile = (sorted: number[], share: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]! : null;

/** How a shadow model has behaved, next to what the rules and people decided. */
export const getFraudModelResults = async (modelId: string) => {
  const model = await db.fraudModelRegistry.findUnique({ where: { id: modelId }, select: { id: true, name: true, version: true, status: true } });
  if (!model) throw new AppError("Fraud model not found", 404, ErrorCode.RESOURCE_NOT_FOUND);

  const [total, rows, failureCount, failures] = await Promise.all([
    db.fraudPrediction.count({ where: { modelRegistryId: modelId } }),
    db.fraudPrediction.findMany({
      where: { modelRegistryId: modelId },
      orderBy: { predictedAt: "desc" },
      take: SAMPLE,
      include: {
        transaction: {
          select: {
            reference: true, amount: true, currencyCode: true,
            riskAnalysis: { select: { decision: true, riskScore: true, reviewStatus: true } },
            securityIncidents: { select: { id: true }, take: 1 },
          },
        },
      },
    }),
    db.fraudInferenceFailure.count({ where: { modelRegistryId: modelId } }),
    db.fraudInferenceFailure.findMany({ where: { modelRegistryId: modelId }, orderBy: { createdAt: "desc" }, take: 5, select: { createdAt: true, reason: true } }),
  ]);

  const items = rows.map((row: any) => {
    const tx = row.transaction;
    return {
      id: row.id,
      reference: tx?.reference ?? null,
      amount: tx?.amount?.toString() ?? null,
      currencyCode: tx?.currencyCode ?? null,
      probability: Number(row.fraudProbability),
      modelFlagged: Boolean(row.prediction?.flagged),
      rulesHeld: tx?.riskAnalysis?.decision === "HOLD",
      rulesScore: tx?.riskAnalysis?.riskScore ?? null,
      // What people concluded: blocked at review or reported by the customer, or released at review.
      outcome: tx?.securityIncidents?.length || tx?.riskAnalysis?.reviewStatus === "REJECTED" ? "BAD"
        : tx?.riskAnalysis?.reviewStatus === "APPROVED" ? "GOOD" : null,
      reasons: row.explanation?.topReasons ?? [],
      latencyMs: row.latencyMs,
      predictedAt: row.predictedAt,
    };
  });

  const count = (test: (item: any) => boolean) => items.filter(test).length;
  const latencies = items.map((i: any) => i.latencyMs).filter((v: unknown) => typeof v === "number").sort((a: number, b: number) => a - b);
  const bands = [[0, 0.02, "Below 0.02"], [0.02, 0.2, "0.02 – 0.2"], [0.2, 0.66, "0.2 – 0.66"], [0.66, 1.01, "0.66 and above"]] as const;

  return {
    model,
    total,
    examined: items.length,
    flagged: count((i) => i.modelFlagged),
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    failures: { count: failureCount, recent: failures },
    distribution: bands.map(([from, to, label]) => ({ label, count: count((i) => i.probability >= from && i.probability < to) })),
    comparison: {
      both: count((i) => i.rulesHeld && i.modelFlagged),
      rulesOnly: count((i) => i.rulesHeld && !i.modelFlagged),
      modelOnly: count((i) => !i.rulesHeld && i.modelFlagged),
      neither: count((i) => !i.rulesHeld && !i.modelFlagged),
    },
    outcomes: (["BAD", "GOOD"] as const).map((outcome) => ({
      outcome,
      total: count((i) => i.outcome === outcome),
      modelFlagged: count((i) => i.outcome === outcome && i.modelFlagged),
      rulesHeld: count((i) => i.outcome === outcome && i.rulesHeld),
    })),
    recent: items.slice(0, 15),
    disagreements: items.filter((i: any) => i.rulesHeld !== i.modelFlagged).slice(0, 15),
  };
};
