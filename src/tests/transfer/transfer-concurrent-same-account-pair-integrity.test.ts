import "../setup";
import { executeTransferServiceForTest } from "../helpers/transferService";
import { afterEach, describe, expect, it } from "vitest";
import { prisma } from "../../config/prisma";

const createdUserIds: string[] = [];
const createdAccountIds: string[] = [];

afterEach(async () => {
  let transactionIds: string[] = [];

  if (createdAccountIds.length > 0) {
    const transactions = await prisma.transaction.findMany({
      where: {
        OR: [
          {
            sourceAccountId: {
              in: createdAccountIds,
            },
          },
          {
            destinationAccountId: {
              in: createdAccountIds,
            },
          },
        ],
      },
      select: {
        id: true,
      },
    });

    transactionIds = transactions.map(
      (transaction) => transaction.id,
    );
  }

  if (transactionIds.length > 0) {
    await prisma.transactionLeg.deleteMany({
      where: {
        transactionId: {
          in: transactionIds,
        },
      },
    });

    await prisma.ledgerEntry.deleteMany({
      where: {
        transactionId: {
          in: transactionIds,
        },
      },
    });

    await prisma.riskReview.deleteMany({
        where: { riskAnalysis: { is: { transactionId: { in: transactionIds } } } },
      });
      await prisma.riskAnalysis.deleteMany({
        where: { transactionId: { in: transactionIds } },
      });

      await prisma.transactionDecisionExplanation.deleteMany({
        where: { transaction: { is: {
        id: {
          in: transactionIds,
        },
      } } },
      });
      await prisma.transaction.deleteMany({
      where: {
        id: {
          in: transactionIds,
        },
      },
    });
  }

  if (createdAccountIds.length > 0) {
    await prisma.accountBalance.deleteMany({
      where: {
        accountId: {
          in: createdAccountIds,
        },
      },
    });

    await prisma.account.deleteMany({
      where: {
        id: {
          in: createdAccountIds,
        },
      },
    });
  }

  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({
      where: {
        id: {
          in: createdUserIds,
        },
      },
    });
  }

  createdAccountIds.length = 0;
  createdUserIds.length = 0;
});

const createUser = async (
  email: string,
  role:
    | "CUSTOMER"
    | "ADMIN"
    | "SUPPORT"
    | "AUDITOR" | "RISK_ANALYST" = "CUSTOMER",
) => {
  const user = await prisma.user.create({
    data: {
      name: `Test User ${Date.now()}-${Math.random()}`,
      email,
      passwordHash: "test-password-hash",
      role,
      status: "ACTIVE",
    },
  });

  createdUserIds.push(user.id);

  return user;
};

const createAccount = async (
  userId: string,
  accountNumber: string,
) => {
  const account = await prisma.account.create({
    data: {
      accountNumber,
      userId,
      status: "ACTIVE",
    },
  });

  createdAccountIds.push(account.id);

  return account;
};



const createBdtBalance = async (
  accountId: string,
  availableBalance: string,
) => {
  return prisma.accountBalance.create({
    data: {
      accountId,
      currencyCode: "BDT",
      availableBalance,
      lockedBalance: "0",
    },
  });
};



describe("14.6.5.3 Same Sender → Same Receiver", () => {
  it(
    "should preserve balances during concurrent transfers between the same account pair",
    async () => {
      // ---------------------------------------------------------
      // Arrange
      // ---------------------------------------------------------

      const senderUser = await createUser(
        `same-pair-sender-${Date.now()}@test.com`,
      );

      const receiverUser = await createUser(
        `same-pair-receiver-${Date.now()}@test.com`,
      );

      const timestamp = Date.now();

      const senderAccount = await createAccount(
        senderUser.id,
        `ACC-SAME-PAIR-SENDER-${timestamp}`,
      );

      const receiverAccount = await createAccount(
        receiverUser.id,
        `ACC-SAME-PAIR-RECEIVER-${timestamp}`,
      );

      // Initial state:
      //
      // Sender       = 10,000
      // Receiver     = 5,000
      // Total        = 15,000

      await createBdtBalance(
        senderAccount.id,
        "10000",
      );

      await createBdtBalance(
        receiverAccount.id,
        "5000",
      );

// ---------------------------------------------------------
      // Act
      // ---------------------------------------------------------

      const transferA = executeTransferServiceForTest(senderUser, {
          senderAccount:
            senderAccount.accountNumber,
          receiverAccount:
            receiverAccount.accountNumber,
          amount: "1000",
          currency: "BDT",
        });

      const transferB = executeTransferServiceForTest(senderUser, {
          senderAccount:
            senderAccount.accountNumber,
          receiverAccount:
            receiverAccount.accountNumber,
          amount: "1000",
          currency: "BDT",
        });

      const [
        responseA,
        responseB,
      ] = await Promise.all([
        transferA,
        transferB,
      ]);

      // ---------------------------------------------------------
      // Response integrity
      // ---------------------------------------------------------

      expect(responseA.status).toBe(200);
      expect(responseB.status).toBe(200);

      // ---------------------------------------------------------
      // Read final balances
      // ---------------------------------------------------------

      const senderBalance =
        await prisma.accountBalance.findUnique({
          where: {
            accountId_currencyCode: {
              accountId: senderAccount.id,
              currencyCode: "BDT",
            },
          },
        });

      const receiverBalance =
        await prisma.accountBalance.findUnique({
          where: {
            accountId_currencyCode: {
              accountId: receiverAccount.id,
              currencyCode: "BDT",
            },
          },
        });

      // ---------------------------------------------------------
      // Balance integrity
      // ---------------------------------------------------------

      expect(senderBalance).not.toBeNull();
      expect(receiverBalance).not.toBeNull();

      expect(
        senderBalance?.availableBalance.toString(),
      ).toBe("8000");

      expect(
        receiverBalance?.availableBalance.toString(),
      ).toBe("7000");

      // ---------------------------------------------------------
      // Transaction integrity
      // ---------------------------------------------------------

      const transactions =
        await prisma.transaction.findMany({
          where: {
            sourceAccountId: senderAccount.id,
            destinationAccountId:
              receiverAccount.id,
          },
        });

      expect(transactions).toHaveLength(2);

      for (const transaction of transactions) {
        expect(transaction.type).toBe(
          "INTERNAL_TRANSFER",
        );

        expect(transaction.status).toBe(
          "COMPLETED",
        );

        expect(
          transaction.amount.toString(),
        ).toBe("1000");

        expect(transaction.currencyCode).toBe(
          "BDT",
        );

        expect(
          transaction.sourceAccountId,
        ).toBe(senderAccount.id);

        expect(
          transaction.destinationAccountId,
        ).toBe(receiverAccount.id);
      }

      // ---------------------------------------------------------
      // Ledger integrity
      // ---------------------------------------------------------

      const transactionIds = transactions.map(
        (transaction) => transaction.id,
      );

      const ledgerEntries =
        await prisma.ledgerEntry.findMany({
          where: {
            transactionId: {
              in: transactionIds,
            },
          },
        });

      expect(ledgerEntries).toHaveLength(4);

      for (const transactionId of transactionIds) {
        const entriesForTransaction =
          ledgerEntries.filter(
            (entry) =>
              entry.transactionId ===
              transactionId,
          );

        expect(
          entriesForTransaction,
        ).toHaveLength(2);

        const debitEntries =
          entriesForTransaction.filter(
            (entry) =>
              entry.entryType === "DEBIT",
          );

        const creditEntries =
          entriesForTransaction.filter(
            (entry) =>
              entry.entryType === "CREDIT",
          );

        expect(debitEntries).toHaveLength(1);
        expect(creditEntries).toHaveLength(1);
      }

      // ---------------------------------------------------------
      // Financial invariant
      // ---------------------------------------------------------

      const totalAfter =
        Number(
          senderBalance?.availableBalance.toString(),
        ) +
        Number(
          receiverBalance?.availableBalance.toString(),
        );

      expect(totalAfter).toBe(15000);
    },
    15000,
  );
});