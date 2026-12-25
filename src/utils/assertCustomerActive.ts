import type { Prisma } from "@prisma/client";

import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";

/**
 * Refuses to move money for a customer who is blocked or suspended. Call inside
 * the financial transaction, after the balance rows are locked. The row lock
 * makes a concurrent status change wait until this transaction finishes.
 */
export const assertCustomerActive = async (
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> => {
  const rows = await tx.$queryRaw<Array<{ status: string }>>`
    SELECT status::text AS status FROM users WHERE id = ${userId}::uuid FOR SHARE
  `;
  if (rows[0]?.status !== "ACTIVE") {
    throw new AppError("The customer is blocked or suspended", 409, ErrorCode.CONFLICT);
  }
};
