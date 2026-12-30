import app from "./app";
import { env } from "./config/env";
import { prisma } from "./config/prisma";
import { ensureRedisConnected, redis } from "./config/redis";
import { shutdown } from "./utils/shutdown";
import { startOutboxPublisher } from "./jobs/outbox-publisher";
import { prepareOnStart, startDemoIdleReset } from "./demo/demo.reset";
import { startFraudModelKeepWarm } from "./monitoring/services/ml-keep-warm";

async function startServer() {
  try {
    // --------------------------------
    // Database connection
    // --------------------------------
    await prisma.$connect();
    console.log("PostgreSQL connected successfully");

    // --------------------------------
    // Redis connection
    // --------------------------------
    await ensureRedisConnected();
    console.log("Redis connected successfully");

    // --------------------------------
    // Start transactional-outbox publisher
    // --------------------------------
    // Transfer events are persisted in PostgreSQL inside the transfer
    // transaction; this publisher forwards committed events to BullMQ.
    startOutboxPublisher();
    startDemoIdleReset();
    // Single free service only: set up the data while already listening.
    if (process.env.PREPARE_ON_START === "true") {
      void prepareOnStart().catch((error: unknown) => {
        console.error("Start-up data setup failed:", error instanceof Error ? error.message : error);
        process.exit(1);
      });
    }
    // Optional: keeps a sleeping free-plan scoring service awake while the API is.
    startFraudModelKeepWarm();

    // --------------------------------
    // Start HTTP server
    // --------------------------------
    const server = app.listen(env.port, () => {
      console.log(`Server running on port ${env.port}`);
    });


    // --------------------------------
    // Process signals
    // --------------------------------
    process.on("SIGTERM", () => {
      void shutdown(server, "SIGTERM")
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    });

    process.on("SIGINT", () => {
      void shutdown(server, "SIGINT")
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    });
  } catch (error) {
    console.error("Failed to start server:", error);

    try {
      await prisma.$disconnect();
    } catch {
      console.error("Failed to disconnect PostgreSQL");
    }

    try {
      if (redis.isOpen) {
        await redis.quit();
      }
    } catch {
      console.error("Failed to disconnect Redis");
    }

    process.exit(1);
  }
}

void startServer();