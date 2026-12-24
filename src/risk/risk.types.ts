export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";
export type RiskDecision = "APPROVE" | "HOLD";

export interface RiskReason {
  ruleId: string;
  description: string;
  points: number;
  severity?: "LOW" | "MEDIUM" | "HIGH";
  evidence?: Record<string, string | number | boolean | null>;
}

export interface MlRiskSignal {
  modelVersion: string;
  score: number; // 0..100
  confidence: number; // 0..1
  shadowMode: boolean;
}

export interface RiskContext {
  userId: string;
  senderAccountId: string;
  receiverAccountId: string;
  receiverAccountNumber: string;
  amount: number;
  currency: string;
  isNewBeneficiary: boolean;
  failedAttemptsLastHour: number;
  transfersLastHour: number;
  transfersLastMinute: number;
  averageCompletedTransferAmount: number | null;
  hourOfDay: number;
}

export interface RiskRuleResult {
  matched: boolean;
  points: number;
  reason?: RiskReason;
}

export interface RiskRule {
  readonly id: string;
  evaluate(context: RiskContext): RiskRuleResult | Promise<RiskRuleResult>;
}

export interface RiskAssessment {
  score: number;
  level: RiskLevel;
  decision: RiskDecision;
  primaryReasonCode: string | null;
  reasons: RiskReason[];
  engineVersion: string;
  mlSignal?: MlRiskSignal;
}
