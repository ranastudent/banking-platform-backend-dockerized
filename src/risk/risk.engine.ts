import type { RiskAssessment, RiskContext, RiskLevel, RiskReason, RiskRule } from "./risk.types";
import { LargeTransferRule } from "./rules/large-transfer.rule";
import { VelocityRule } from "./rules/velocity.rule";
import { NewBeneficiaryRule } from "./rules/new-beneficiary.rule";
import { FailedAttemptsRule } from "./rules/failed-attempts.rule";
import { UnusualPatternRule } from "./rules/unusual-pattern.rule";

const severityFromPoints = (points: number): "LOW" | "MEDIUM" | "HIGH" => {
  if (points >= 35) return "HIGH";
  if (points >= 20) return "MEDIUM";
  return "LOW";
};

export class RuleBasedRiskEngine {
  constructor(
    private readonly rules: RiskRule[] = [
      new LargeTransferRule(),
      new VelocityRule(),
      new NewBeneficiaryRule(),
      new FailedAttemptsRule(),
      new UnusualPatternRule(),
    ],
    private readonly holdThreshold = 60,
    private readonly mediumThreshold = 35,
  ) {}

  async assess(context: RiskContext): Promise<RiskAssessment> {
    const results = await Promise.all(this.rules.map((rule) => rule.evaluate(context)));
    const reasons: RiskReason[] = results
      .flatMap((result) =>
        result.matched && result.reason
          ? [{ ...result.reason, severity: result.reason.severity ?? severityFromPoints(result.points) }]
          : [],
      )
      .sort((a, b) => b.points - a.points);

    const score = Math.min(100, results.reduce((total, result) => total + result.points, 0));
    const level: RiskLevel =
      score >= this.holdThreshold ? "HIGH" : score >= this.mediumThreshold ? "MEDIUM" : "LOW";

    return {
      score,
      level,
      decision: score >= this.holdThreshold ? "HOLD" : "APPROVE",
      primaryReasonCode: reasons[0]?.ruleId ?? null,
      reasons,
      engineVersion: "rules-v1.1",
    };
  }
}

export const riskEngine = new RuleBasedRiskEngine();
