import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";

/** Everyone who took part in holding or blocking the appealed transaction. */
export const appealParticipants = async (db: any, decisionExplanationId: string): Promise<Set<string>> => {
  const explanation = await db.transactionDecisionExplanation.findUnique({
    where: { id: decisionExplanationId }, select: { transactionId: true },
  });
  if (!explanation) return new Set();
  const analyses = { riskAnalysis: { transactionId: explanation.transactionId } };
  const [reviews, recommendations] = await Promise.all([
    db.riskReview.findMany({ where: analyses, select: { reviewerId: true } }),
    db.riskRecommendation.findMany({ where: analyses, select: { analystId: true } }),
  ]);
  return new Set([...reviews.map((r: any) => r.reviewerId), ...recommendations.map((r: any) => r.analystId)]);
};

/*
 * Whoever took part in the block does not judge the appeal. Appeals belong to
 * risk analysts; a super admin steps in only when every active analyst took part.
 */
export const assertMayReviewAppeal = async (db: any, userId: string, decisionExplanationId: string): Promise<void> => {
  const participants = await appealParticipants(db, decisionExplanationId);
  if (participants.has(userId)) {
    throw new AppError("You took part in the decision being appealed. Someone else must review it", 403, ErrorCode.FORBIDDEN);
  }
  const user = await db.user.findUnique({ where: { id: userId }, select: { role: true, isSuperAdmin: true } });
  if (user?.role === "RISK_ANALYST") return;
  const freeAnalyst = await db.user.findFirst({
    where: { role: "RISK_ANALYST", status: "ACTIVE", id: { notIn: [...participants] } }, select: { id: true },
  });
  if (user?.role === "ADMIN" && user.isSuperAdmin && !freeAnalyst) return;
  throw new AppError("A risk analyst decides appeals", 403, ErrorCode.FORBIDDEN);
};
