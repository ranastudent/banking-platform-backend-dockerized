import { randomUUID as id } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../config/prisma";
import { bootstrapSystem } from "../../admin/services/bootstrap.service";
import { comparePassword } from "../../auth/utils/password";

const PASSWORD = "Bootstrap-test-password-1";
const email = () => `boot-${id()}@example.test`;

describe("first super admin on a new server", () => {
  let existing: string[] = [];
  beforeAll(async () => {
    existing = (await prisma.user.findMany({ where: { isSuperAdmin: true }, select: { id: true } })).map((u) => u.id);
    await prisma.user.updateMany({ where: { id: { in: existing } }, data: { isSuperAdmin: false } });
  });
  afterAll(async () => {
    await prisma.user.updateMany({ where: { email: { startsWith: "boot-" } }, data: { isSuperAdmin: false } });
    await prisma.user.updateMany({ where: { id: { in: existing } }, data: { isSuperAdmin: true } });
  });

  it("refuses weak input and never promotes an existing account", async () => {
    await expect(bootstrapSystem({ email: email(), password: "short" })).rejects.toThrow("12 characters");
    const taken = email();
    await prisma.user.create({ data: { name: "c", email: taken, passwordHash: "x", role: "CUSTOMER", status: "ACTIVE" } });
    await expect(bootstrapSystem({ email: taken, password: PASSWORD })).rejects.toThrow("already belongs");
    expect((await prisma.user.findUniqueOrThrow({ where: { email: taken } })).role).toBe("CUSTOMER");
  });

  it("creates exactly one super admin, even when started twice at once", async () => {
    const [first, second] = [email(), email()];
    const results = await Promise.all([first, second].map((e) => bootstrapSystem({ email: e, password: PASSWORD })));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const admins = await prisma.user.findMany({ where: { email: { in: [first, second] } } });
    expect(admins).toHaveLength(1);
    expect(admins[0]).toMatchObject({ role: "ADMIN", isSuperAdmin: true, status: "ACTIVE" });
    expect(await comparePassword(PASSWORD, admins[0]!.passwordHash)).toBe(true);

    const again = await bootstrapSystem({ email: admins[0]!.email, password: "A-completely-different-password" });
    expect(again.created).toBe(false);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: admins[0]!.id } })).passwordHash).toBe(admins[0]!.passwordHash);
    expect(await prisma.currency.count({ where: { code: { in: ["BDT", "USD", "EUR", "GBP", "JPY"] } } })).toBe(5);
  });
});
