import { assertCurrencyPrecision } from "../../utils/currencyPrecision";
import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { env } from "../../config/env";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { WithdrawalInput } from "../../account/schemas/withdrawal.schema";
import type { AuthUser } from "../../types/auth";
import { assertDailyWithdrawalLimit, toBdt } from "./transaction-limits.service";

const WITHDRAWAL_HOLD_MS = 24 * 60 * 60 * 1000;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type WithdrawalFailurePoint =
  | "after-debit"
  | "after-transaction"
  | "after-ledger"
  | "after-audit";

type WithdrawalServiceOptions = {
  failurePoint?: WithdrawalFailurePoint;
  auditContext?: AuditContext;
  transactionMetadata?: Prisma.InputJsonObject;
};

const simulateWithdrawalFailure = (
  failurePoint:
    | WithdrawalFailurePoint
    | undefined,
  currentPoint: WithdrawalFailurePoint,
): void => {
  if (failurePoint === currentPoint) {
    throw new Error(
      `Simulated withdrawal failure at ${currentPoint}`,
    );
  }
};

type LockedAccountRow = {
  id: string;
  user_id: string;
  account_number: string;
  account_type: string;
  status: string;
};

const shareLockWithdrawalAccount = async (
  tx: Prisma.TransactionClient,
  accountId: string,
): Promise<LockedAccountRow> => {
  const accounts = await tx.$queryRaw<
    LockedAccountRow[]
  >`
    SELECT
      id,
      user_id,
      account_number,
      account_type,
      status
    FROM accounts
    WHERE id = CAST(${accountId} AS uuid)
    FOR SHARE
  `;

  const account = accounts[0];

  if (!account) {
    throw new AppError(
      "Account not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  return account;
};

const validateWithdrawalCurrency = async (
  tx: Prisma.TransactionClient,
  currencyCode: string,
) => {
  const currency = await tx.currency.findUnique({
    where: {
      code: currencyCode,
    },
    select: {
      code: true,
      name: true,
      symbol: true,
      decimalPlaces: true,
      isActive: true,
    },
  });

  if (!currency) {
    throw new AppError(
      "Currency not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  if (!currency.isActive) {
    throw new AppError(
      "Currency is inactive",
      409,
      ErrorCode.CONFLICT,
    );
  }

  return currency;
};

const lockWithdrawalBalance = async (
  tx: Prisma.TransactionClient,
  accountId: string,
  currencyCode: string,
) => {
  const rows = await tx.$queryRaw<Array<{
    id: string;
    currencyCode: string;
    availableBalance: Prisma.Decimal;
    lockedBalance: Prisma.Decimal;
  }>>`
    SELECT
      id,
      currency_code AS "currencyCode",
      available_balance AS "availableBalance",
      locked_balance AS "lockedBalance"
    FROM account_balances
    WHERE account_id = CAST(${accountId} AS uuid)
      AND currency_code = ${currencyCode}
    FOR UPDATE
  `;

  return rows[0] ?? null;
};

/*
 * 13.7
 *
 * Lock the exact balance row before reading financial state.
 */
const getWithdrawalBalance = async (
  tx: Prisma.TransactionClient,
  accountId: string,
  currencyCode: string,
) => {
  const balance = await lockWithdrawalBalance(
    tx,
    accountId,
    currencyCode,
  );

  if (!balance) {
    return {
      id: null,
      currencyCode,
      availableBalance: new Prisma.Decimal(0),
      lockedBalance: new Prisma.Decimal(0),
    };
  }

  return balance;
};

/*
 * 13.8
 *
 * Only availableBalance can be used for a withdrawal.
 */
const ensureSufficientWithdrawalBalance = (
  availableBalance: Prisma.Decimal,
  withdrawalAmount: Prisma.Decimal,
): void => {
  if (availableBalance.lt(withdrawalAmount)) {
    throw new AppError(
      "Insufficient balance",
      409,
      ErrorCode.INSUFFICIENT_BALANCE,
    );
  }
};

/*
 * 13.9
 *
 * Maximum amount allowed for one withdrawal.
 */
const ensureWithdrawalTransactionLimit = async (
  tx: Prisma.TransactionClient,
  withdrawalAmount: Prisma.Decimal,
  currencyCode: string,
): Promise<void> => {
  const maximumAmount = new Prisma.Decimal(
    env.withdrawal.maxAmount,
  );

  // The maximum is a BDT value; other currencies are converted before comparing.
  if ((await toBdt(tx, currencyCode, withdrawalAmount)).gt(maximumAmount)) {
    throw new AppError(
      "Withdrawal amount exceeds the transaction limit",
      409,
      ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
    );
  }
};

/*
 * 13.10
 *
 * Place the requested amount on hold. The funds remain in the account
 * but are no longer available for spending while admin review is pending.
 */
const holdWithdrawalBalance = async (
  tx: Prisma.TransactionClient,
  balanceId: string | null,
  withdrawalAmount: Prisma.Decimal,
) => {
  if (!balanceId) {
    throw new AppError(
      "Insufficient balance",
      409,
      ErrorCode.INSUFFICIENT_BALANCE,
    );
  }

  // Update and read back in one statement, to keep the row lock short.
  const [balance] = await tx.accountBalance.updateManyAndReturn({
    where: {
      id: balanceId,
      availableBalance: {
        gte: withdrawalAmount,
      },
    },
    data: {
      availableBalance: {
        decrement: withdrawalAmount,
      },
      lockedBalance: {
        increment: withdrawalAmount,
      },
    },
    select: {
      id: true,
      currencyCode: true,
      availableBalance: true,
      lockedBalance: true,
    },
  });

  if (!balance) {
    throw new AppError(
      "Insufficient balance",
      409,
      ErrorCode.INSUFFICIENT_BALANCE,
    );
  }

  return balance;
};

/*
 * 13.11
 *
 * Create the internal financial transaction.
 *
 * For withdrawal:
 * sourceAccountId = withdrawing account
 * destinationAccountId = null
 */
const createWithdrawalTransaction = async (
  tx: Prisma.TransactionClient,
  accountId: string,
  amount: Prisma.Decimal,
  currencyCode: string,
  expiresAt: Date,
  requestedByUserId: string,
  additionalMetadata?: Prisma.InputJsonObject,
) => {
  return tx.transaction.create({
    data: {
      reference: `WDL-${randomUUID()}`,
      type: "WITHDRAWAL",
      status: "PENDING",
      amount,
      currencyCode,
      sourceAccountId: accountId,
      destinationAccountId: null,
      provider: "INTERNAL",
      expiresAt,

      metadata: {
        operation: "ACCOUNT_WITHDRAWAL",
        accountId,
        currencyCode,
        ...(additionalMetadata ?? {}),
        requestedByUserId,
        withdrawalHoldMode: "LOCKED",
      },
    },
    select: {
      id: true,
      reference: true,
      type: true,
      status: true,
      amount: true,
      currencyCode: true,
      sourceAccountId: true,
      destinationAccountId: true,
      provider: true,
      expiresAt: true,
      createdAt: true,
    },
  });
};

/*
 * 13.12
 *
 * Create the debit ledger entry using the exact
 * before/after balance values from this operation.
 */
const createWithdrawalLedgerEntry = async (
  tx: Prisma.TransactionClient,
  transactionId: string,
  accountId: string,
  currencyCode: string,
  amount: Prisma.Decimal,
  balanceBefore: Prisma.Decimal,
  balanceAfter: Prisma.Decimal,
) => {
  return tx.ledgerEntry.create({
    data: {
      transactionId,
      accountId,
      currencyCode,
      entryType: "DEBIT",
      amount,
      balanceBefore,
      balanceAfter,
    },
    select: {
      id: true,
      transactionId: true,
      accountId: true,
      currencyCode: true,
      entryType: true,
      amount: true,
      balanceBefore: true,
      balanceAfter: true,
      createdAt: true,
    },
  });
};

/*
 * 13.13
 *
 * Create an audit log for the withdrawal.
 *
 * The audit log is created inside the same Prisma
 * transaction as the balance debit, transaction,
 * and ledger entry.
 */
const createWithdrawalAuditLog = async (
  tx: Prisma.TransactionClient,
  userId: string,
  userRole: string,
  accountId: string,
  accountNumber: string,
  transactionId: string,
  transactionReference: string,
  amount: Prisma.Decimal,
  currencyCode: string,
  auditContext: AuditContext = {},
) => {
  return writeAuditLog(
    {
      userId,
      action: "WITHDRAWAL_CREATED",
      resource: "TRANSACTION",
      resourceId: transactionId,
      description: `Withdrawal transaction ${transactionReference} created for account ${accountNumber}`,
      ...auditContext,
      metadata: {
        operation: "ACCOUNT_WITHDRAWAL",
        transactionId,
        transactionReference,
        accountId,
        accountNumber,
        amount: amount.toString(),
        currencyCode,
        userRole,
      },
    },
    tx,
  );
};

export const prepareWithdrawal = async (
  user: AuthUser,
  accountId: string,
  input: WithdrawalInput,
  options: WithdrawalServiceOptions = {},
) => {
  if (!UUID_REGEX.test(accountId)) {
    throw new AppError(
      "Invalid account ID",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  return prisma.$transaction(async (tx) => {
    /*
     * 13.5
     * Lock account before reading financial state.
     */
    const account = await shareLockWithdrawalAccount(
      tx,
      accountId,
    );

    /*
     * 13.3
     * Authorization / ownership.
     */
    if (
      user.role === "CUSTOMER" &&
      account.user_id !== user.id
    ) {
      throw new AppError(
        "You do not have permission to withdraw from this account",
        403,
        ErrorCode.FORBIDDEN,
      );
    }

    if (
      user.role !== "CUSTOMER" &&
      user.role !== "ADMIN"
    ) {
      throw new AppError(
        "You do not have permission to perform a withdrawal",
        403,
        ErrorCode.FORBIDDEN,
      );
    }

    /*
     * Account must be active.
     */
    if (account.status !== "ACTIVE") {
      throw new AppError(
        "Withdrawals are not allowed for inactive accounts",
        409,
        ErrorCode.CONFLICT,
      );
    }

    /*
     * 13.6
     * Validate currency.
     */
    const currency =
      await validateWithdrawalCurrency(
        tx,
        input.currency,
      );

    const amount = new Prisma.Decimal(
      input.amount,
    );

    assertCurrencyPrecision(amount, currency);

    // Checked here too, so no caller can reverse a hold with a negative amount.
    if (amount.lte(0)) {
      throw new AppError("Amount must be greater than zero", 400, ErrorCode.BAD_REQUEST);
    }

    /*
     * 13.7
     * Lookup requested currency balance.
     */
    const balance =
      await getWithdrawalBalance(
        tx,
        account.id,
        currency.code,
      );

    /*
     * 13.8
     * Protect against insufficient balance.
     */
    ensureSufficientWithdrawalBalance(
      balance.availableBalance,
      amount,
    );

    /*
     * 13.9
     * Check per-transaction limit.
     */
    await ensureWithdrawalTransactionLimit(
      tx,
      amount,
      currency.code,
    );

    /*
     * Phase 27 — Daily withdrawal limit.
     * The account balance row has already been locked FOR UPDATE, which
     * serializes withdrawals and transfers that debit this same balance.
     */
    await assertDailyWithdrawalLimit(tx, {
      accountId: account.id,
      currencyCode: currency.code,
      amount,
    });

    /*
     * 13.10
     * Move the amount from available to locked balance.
     */
    const heldBalance =
      await holdWithdrawalBalance(
        tx,
        balance.id,
        amount,
      );
    simulateWithdrawalFailure(
      options.failurePoint,
      "after-debit",
    );

    /*
     * 13.11
     * Create the internal withdrawal transaction.
     */
    const transaction =
      await createWithdrawalTransaction(
        tx,
        account.id,
        amount,
        currency.code,
        new Date(Date.now() + WITHDRAWAL_HOLD_MS),
        user.id,
        options.transactionMetadata,
      );
    
    simulateWithdrawalFailure(
      options.failurePoint,
      "after-transaction"
    );

    /*
     * 13.12
     * Create the corresponding DEBIT ledger entry.
     */
    const ledgerEntry =
      await createWithdrawalLedgerEntry(
        tx,
        transaction.id,
        account.id,
        currency.code,
        amount,
        balance.availableBalance,
        heldBalance.availableBalance,
      );
    simulateWithdrawalFailure(
      options.failurePoint,
      "after-ledger",
    );

    /*
    * 13.13
    * Create the withdrawal audit log.
    */
    const auditLog = await createWithdrawalAuditLog(
      tx,
      user.id,
      user.role,
      account.id,
      account.account_number,
      transaction.id,
      transaction.reference,
      amount,
      currency.code,
      options.auditContext,
    );

    simulateWithdrawalFailure(
      options.failurePoint,
      "after-audit",
    );

    await tx.outboxEvent.create({
      data: {
        eventType: "NOTIFICATION_REQUESTED",
        payload: {
          userId: account.user_id,
          notificationType: "WITHDRAWAL_SUCCESS",
          title: "Withdrawal request submitted",
          message: `Your withdrawal request for ${amount.toString()} ${currency.code} is pending admin review. It expires in 24 hours if no action is taken. Reference: ${transaction.reference}.`,
          metadata: {
            transactionId: transaction.id,
            transactionReference: transaction.reference,
            accountId: account.id,
            amount: amount.toString(),
            currencyCode: currency.code,
          },
        },
      },
    });

    return {
      account: {
        id: account.id,
        userId: account.user_id,
        accountNumber:
          account.account_number,
        accountType:
          account.account_type,
        status: account.status,
      },

      currency,

      amount,

      balanceBefore:
        balance.availableBalance.toString(),

      balanceAfter:
        heldBalance.availableBalance.toString(),

      lockedBalance:
        heldBalance.lockedBalance.toString(),

      transaction: {
        id: transaction.id,
        reference:
          transaction.reference,
        type: transaction.type,
        status:
          transaction.status,
        amount:
          transaction.amount.toString(),
        currencyCode:
          transaction.currencyCode,
        sourceAccountId:
          transaction.sourceAccountId,
        destinationAccountId:
          transaction.destinationAccountId,
        provider:
          transaction.provider,
        expiresAt:
          transaction.expiresAt,
        createdAt:
          transaction.createdAt,
      },

      ledgerEntry: {
        id: ledgerEntry.id,
        transactionId:
          ledgerEntry.transactionId,
        accountId:
          ledgerEntry.accountId,
        currencyCode:
          ledgerEntry.currencyCode,
        entryType:
          ledgerEntry.entryType,
        amount:
          ledgerEntry.amount.toString(),
        balanceBefore:
          ledgerEntry.balanceBefore.toString(),
        balanceAfter:
          ledgerEntry.balanceAfter.toString(),
        createdAt:
          ledgerEntry.createdAt,
      },

      auditLog: {
        id: auditLog.id,
        userId: auditLog.userId,
        action: auditLog.action,
        entityType: auditLog.entityType,
        entityId: auditLog.entityId,
        description: auditLog.description,
        metadata: auditLog.metadata,
        createdAt: auditLog.createdAt,
      },
    };
  },
  {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  },
 );
};

/*
 * Existing authorization-only operation.
 *
 * Kept temporarily until the controller is switched
 * to the complete financial withdrawal flow.
 */
export const authorizeWithdrawal = async (
  accountId: string,
  userId: string,
  userRole: string,
) => {
  if (!UUID_REGEX.test(accountId)) {
    throw new AppError(
      "Invalid account ID",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const account =
    await prisma.account.findUnique({
      where: {
        id: accountId,
      },
    });

  if (!account) {
    throw new AppError(
      "Account not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  if (
    userRole === "CUSTOMER" &&
    account.userId !== userId
  ) {
    throw new AppError(
      "You do not have permission to withdraw from this account",
      403,
      ErrorCode.FORBIDDEN,
    );
  }

  if (
    userRole !== "CUSTOMER" &&
    userRole !== "ADMIN"
  ) {
    throw new AppError(
      "You do not have permission to perform a withdrawal",
      403,
      ErrorCode.FORBIDDEN,
    );
  }

  return account;
};