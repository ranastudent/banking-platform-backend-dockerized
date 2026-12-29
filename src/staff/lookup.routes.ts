import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma";
import { authenticate } from "../middleware/authenticate";
import { authorize } from "../middleware/authorize";
import { validate } from "../middleware/validate";

/*
 * Staff forms used to ask for raw ids (UUIDs) nobody knows. This lets a picker
 * find a customer by name, email, phone or account number and fill the ids in.
 * Read-only, and only what these roles could already see elsewhere.
 */
const querySchema = z.object({ query: z.string().trim().min(2, "Type at least 2 characters").max(100) }).strict();

const router = Router();

router.get(
  "/customers",
  authenticate,
  authorize("SUPPORT", "AUDITOR", "ADMIN", "RISK_ANALYST"),
  validate({ query: querySchema }),
  async (req: Request, res: Response) => {
    const query = String(req.query.query).trim();
    const text = { contains: query, mode: "insensitive" as const };
    const customers = await prisma.user.findMany({
      where: {
        role: "CUSTOMER",
        OR: [{ name: text }, { email: text }, { phone: text }, { accounts: { some: { accountNumber: { contains: query } } } }],
      },
      orderBy: { name: "asc" },
      take: 10,
      select: {
        id: true, name: true, email: true, status: true,
        accounts: {
          orderBy: { createdAt: "asc" },
          select: { id: true, accountNumber: true, accountType: true, status: true, balances: { select: { currencyCode: true } } },
        },
        beneficiaries: {
          orderBy: { createdAt: "desc" },
          take: 20,
          select: { id: true, displayName: true, accountReference: true, beneficiaryType: true, status: true },
        },
      },
    });
    res.status(200).json({ success: true, data: { customers }, requestId: req.requestId });
  },
);

export default router;
