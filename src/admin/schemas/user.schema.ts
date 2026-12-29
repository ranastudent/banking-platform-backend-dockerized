import { z } from "zod";

export const updateUserStatusSchema = z
  .object({
    status: z.enum(["ACTIVE", "BLOCKED", "SUSPENDED"]),
    // Kept with the request so the approving admin and the auditors can see why.
    reason: z.string().trim().min(10, "Give a reason of at least 10 characters").max(500),
  })
  .strict();

export type UpdateUserStatusInput = z.infer<
  typeof updateUserStatusSchema
>;