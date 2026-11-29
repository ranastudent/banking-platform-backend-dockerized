import { z } from "zod";

const paymentProviderSchema = z.enum([
  "INTERNAL",
  "BKASH",
  "NAGAD",
  "ROCKET",
  "PAYPAL",
  "PAYONEER",
  "WISE",
  "STRIPE",
]);

const currencyCodeSchema = z
  .string()
  .trim()
  .length(3, "Currency code must contain exactly 3 letters")
  .regex(/^[A-Za-z]{3}$/, "Currency code must contain only letters")
  .transform((value) => value.toUpperCase());

const accountReferenceSchema = z
  .string()
  .trim()
  .min(4, "Account number must contain at least 4 characters")
  .max(64, "Account number must not exceed 64 characters")
  .refine(
    (value) => !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value),
    "Use the customer-facing account number, not an internal account UUID",
  );

export const beneficiaryIdParamsSchema = z
  .object({
    beneficiaryId: z.string().uuid("Invalid beneficiary ID"),
  })
  .strict();

export const createBeneficiarySchema = z
  .object({
    beneficiaryType: z.enum(["INTERNAL", "EXTERNAL"]),
    displayName: z
      .string()
      .trim()
      .min(1, "Beneficiary nickname is required")
      .max(100, "Beneficiary nickname must not exceed 100 characters"),
    accountReference: accountReferenceSchema,
    provider: paymentProviderSchema.nullable().optional(),
    currencyCode: currencyCodeSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.beneficiaryType === "INTERNAL" && value.provider && value.provider !== "INTERNAL") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider"],
        message: "Internal beneficiaries must use the INTERNAL provider",
      });
    }
    if (value.beneficiaryType === "EXTERNAL" && (!value.provider || value.provider === "INTERNAL")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider"],
        message: "External beneficiaries require an external provider",
      });
    }
  });

export const updateBeneficiarySchema = z
  .object({
    // Only the customer's nickname is editable. Recipient account identity
    // must not be changed through the update endpoint.
    displayName: z
      .string()
      .trim()
      .min(1, "Beneficiary nickname cannot be empty")
      .max(100, "Beneficiary nickname must not exceed 100 characters")
      .optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one supported field must be provided",
  });

export const listBeneficiariesQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(2_147_483_647).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["ACTIVE", "INACTIVE", "BLOCKED"]).optional(),
  })
  .strict();

export type BeneficiaryIdParams = z.infer<typeof beneficiaryIdParamsSchema>;
export type CreateBeneficiaryInput = z.infer<typeof createBeneficiarySchema>;
export type UpdateBeneficiaryInput = z.infer<typeof updateBeneficiarySchema>;
export type ListBeneficiariesQuery = z.infer<typeof listBeneficiariesQuerySchema>;
