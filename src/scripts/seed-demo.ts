/** Creates or repairs the demo accounts. Does nothing unless DEMO_MODE=true. */
import { prisma } from "../config/prisma";
import { ensureRedisConnected } from "../config/redis";
import { isDemoMode } from "../demo/demo.config";

const run = async () => {
  if (!isDemoMode()) return console.log("Demo mode is off. No demo data was created.");
  await ensureRedisConnected();
  const { isDemoResetEnabled, resetDemo } = await import("../demo/demo.reset");
  // A free server that has slept starts here, so every visit begins from the sample data.
  if (isDemoResetEnabled()) await resetDemo();
  else await (await import("../demo/demo.seed")).seedDemo();
  console.log("Demo accounts are ready.");
};

run()
  .catch((error: unknown) => {
    console.error("Demo setup failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
