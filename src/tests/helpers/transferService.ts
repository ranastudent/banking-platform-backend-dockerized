/**
 * Runs the financial transfer service directly for concurrency/locking tests.
 * These tests intentionally isolate database locking and atomicity from the
 * customer OTP-request cooldown (one active OTP per customer).
 */
import { AppError } from "../../errors/AppError";
import { prepareTransfer } from "../../transaction/services/transfer.service";
import type { AuthUser } from "../../types/auth";
import type { TransferInput } from "../../transaction/schemas/transfer.schema";

export const executeTransferServiceForTest = async (
  user: AuthUser,
  input: TransferInput,
): Promise<{ status: number; result?: unknown; error?: unknown }> => {
  try {
    const result = await prepareTransfer(user, input);
    return { status: 200, result };
  } catch (error) {
    return {
      status: error instanceof AppError ? error.statusCode : 500,
      error,
    };
  }
};
