import { z } from "zod";

const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Currency must be a 3-letter code");
const amount = z.string().trim().regex(/^(?:0|[1-9]\d{0,14})(?:\.\d{1,8})?$/, "Amount is not valid")
  .refine((v) => Number(v) > 0, "Amount must be greater than zero");
const reference = z.string().trim().max(200).optional();

export const createFxRequestSchema = z.object({
  accountId: z.string().uuid(),
  sourceCurrency: currency,
  requestedCurrency: currency,
  requestedAmount: amount,
  purposeCategory: z.enum(["TRAVEL", "EDUCATION", "MEDICAL", "BUSINESS", "FAMILY_SUPPORT", "OTHER"]),
  purposeDescription: z.string().trim().min(10, "Describe the purpose in at least 10 characters").max(1000),
  supportingReference: reference,
});

export const respondFxRequestSchema = z.object({
  response: z.string().trim().min(3, "Response must contain at least 3 characters").max(1000),
  supportingReference: reference,
});

export const fxQuoteSchema = z.object({
  sourceCurrency: currency,
  targetCurrency: currency,
  sourceAmount: amount,
});

export type CreateFxRequestInput = z.infer<typeof createFxRequestSchema>;
export type RespondFxRequestInput = z.infer<typeof respondFxRequestSchema>;
export type FxQuoteInput = z.infer<typeof fxQuoteSchema>;
