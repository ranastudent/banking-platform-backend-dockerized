import { z } from "zod";

export const riskReviewDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  comment: z.string().trim().max(1000).optional(),
}).strict();

export type RiskReviewDecisionInput = z.infer<typeof riskReviewDecisionSchema>;

export const riskRecommendationSchema = z.object({
  recommendation: z.enum(["APPROVED", "REJECTED"]),
  comment: z.string().trim().min(5, "Explain your recommendation in a few words").max(1000),
}).strict();
