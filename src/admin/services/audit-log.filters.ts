import type { Prisma } from "@prisma/client";
import { z } from "zod";

const text = z.string().trim().min(1).max(100).optional();
export const auditLogFilterSchema = z.object({
  action: text,
  entityType: text,
  actor: text,
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
export type AuditLogFilters = z.infer<typeof auditLogFilterSchema>;

export const auditLogWhere = (filters: AuditLogFilters): Prisma.AuditLogWhereInput => ({
  ...(filters.action ? { action: { contains: filters.action, mode: "insensitive" } } : {}),
  ...(filters.entityType ? { entityType: { equals: filters.entityType, mode: "insensitive" } } : {}),
  ...(filters.actor ? {
    user: { OR: [
      { name: { contains: filters.actor, mode: "insensitive" } },
      { email: { contains: filters.actor, mode: "insensitive" } },
    ] },
  } : {}),
  ...(filters.from || filters.to
    ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } }
    : {}),
});

// A cell starting with these would run as a formula in a spreadsheet.
const csvCell = (value: unknown): string => {
  let cell = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return `"${cell.replaceAll('"', '""')}"`;
};

export const toCsv = (rows: unknown[][]): string => rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
