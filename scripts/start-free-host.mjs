// For hosts whose free plan has a single small service and no separate worker.
// Applies migrations, creates the currencies and first super admin if missing,
// then runs the API and the background worker in ONE process to save memory.
// docker-compose does not use this file: it runs them as separate containers.
import { spawnSync } from "node:child_process";

function runOnce(label, command, args) {
  const { status } = spawnSync(command, args, { stdio: "inherit" });
  if (status !== 0) {
    console.error(`[start] ${label} failed`);
    process.exit(status ?? 1);
  }
}

runOnce("database migration", "npx", ["--no-install", "prisma", "migrate", "deploy"]);
runOnce("first-time setup", process.execPath, ["dist/scripts/bootstrap-admin.js"]);
// Does nothing unless DEMO_MODE=true.
runOnce("demo setup", process.execPath, ["dist/scripts/seed-demo.js"]);

await import("../dist/server.js");
await import("../dist/jobs/worker.js");
