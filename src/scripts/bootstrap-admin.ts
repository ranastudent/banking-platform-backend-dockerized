/** One-time setup of a new server: `npm run bootstrap:admin` after the migrations. */
import { env } from "../config/env";
import { prisma } from "../config/prisma";
import { bootstrapSystem } from "../admin/services/bootstrap.service";

bootstrapSystem({ email: env.defaultAdminEmail, password: process.env.DEFAULT_ADMIN_PASSWORD ?? "" })
  .then(({ created }) => {
    console.log("Currencies are ready.");
    console.log(created
      ? `Super admin created: ${env.defaultAdminEmail}`
      : "A super admin already exists. No account was changed.");
  })
  .catch((error: unknown) => {
    console.error("Bootstrap failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
