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
  // Optional: the app works the same without the fraud scoring service.
  const { ensureDemoFraudModel } = await import("../demo/demo.fraud-model");
  await ensureDemoFraudModel()
    .then((added) => console.log(added ? "Fraud model registered (shadow mode)." : "Fraud model: nothing to register."))
    .catch((error: unknown) => console.error("Fraud model was not registered:", error instanceof Error ? error.message : error));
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
