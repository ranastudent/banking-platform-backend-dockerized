/** Persist customer-safe and analyst-only decision timeline events. */
export const recordDecisionTimelineWithClient = async (client: any, input: {
  transactionId: string; customerId: string; eventType: string;
  publicTitle: string; publicMessage: string; internalDetails?: unknown;
  actorType?: string; actorId?: string; decisionExplanationId?: string;
}) => {
  const existing = await client.transactionDecisionTimeline.findFirst({
    where: { transactionId: input.transactionId, eventType: input.eventType, decisionExplanationId: input.decisionExplanationId ?? null },
  });
  if (existing) return existing;
  return client.transactionDecisionTimeline.create({
    data: {
      transactionId: input.transactionId, customerId: input.customerId, eventType: input.eventType,
      publicTitle: input.publicTitle, publicMessage: input.publicMessage,
      internalDetails: input.internalDetails as any,
      actorType: input.actorType ?? "SYSTEM", actorId: input.actorId,
      decisionExplanationId: input.decisionExplanationId,
    },
  });
};

