import { config as loadDotenv } from "dotenv";

// Tests take their settings from .env.test only (see vitest.config.ts), never
// from a developer's own .env, so they behave the same on every machine.
if (process.env.NODE_ENV !== "test") loadDotenv();

const nodeEnv = process.env.NODE_ENV?.trim() || "development";

const requiredEnv = [
  "DATABASE_URL",
  "REDIS_URL",
  ...(nodeEnv === "test"
    ? [
        "TEST_DATABASE_NAME",
        "TEST_DATABASE_HOST",
        "TEST_REDIS_HOST",
        "PRODUCTION_DATABASE_HOST",
        "PRODUCTION_REDIS_HOST",
      ]
    : []),
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "DEFAULT_ADMIN_EMAIL",
  "DEFAULT_ADMIN_PASSWORD",
  "CORS_ORIGINS",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "EMAIL_FROM",
] as const;

for (const key of requiredEnv) {
  const value = process.env[key]?.trim();

  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const databaseUrl = process.env.DATABASE_URL!.trim();
const redisUrl = process.env.REDIS_URL!.trim();

const parseUrl = (value: string, name: string): URL => {
  try {
    return new URL(value);
  } catch {
    throw new Error(`Invalid URL in environment variable: ${name}`);
  }
};

if (process.env.DOCKERIZED?.trim().toLowerCase() === "true" && nodeEnv === "development") {
  const database = parseUrl(databaseUrl, "DATABASE_URL");
  const redis = parseUrl(redisUrl, "REDIS_URL");

  if (
    database.hostname !== "postgres" ||
    !["postgres:", "postgresql:"].includes(database.protocol) ||
    redis.hostname !== "redis" ||
    !["redis:", "rediss:"].includes(redis.protocol)
  ) {
    throw new Error("Docker development safety check failed: use the Compose postgres and redis services.");
  }
}

if (nodeEnv === "test") {
  const expectedDatabaseHost = process.env.TEST_DATABASE_HOST!.trim().toLowerCase();
  const expectedRedisHost = process.env.TEST_REDIS_HOST!.trim().toLowerCase();
  const productionDatabaseHost = process.env.PRODUCTION_DATABASE_HOST!.trim().toLowerCase();
  const productionRedisHost = process.env.PRODUCTION_REDIS_HOST!.trim().toLowerCase();
  const expectedDatabaseName = process.env.TEST_DATABASE_NAME!.trim();

  if (
    !expectedDatabaseHost ||
    !expectedRedisHost ||
    !productionDatabaseHost ||
    !productionRedisHost ||
    !expectedDatabaseName
  ) {
    throw new Error(
      "Test environment requires explicit test and production hosts and TEST_DATABASE_NAME",
    );
  }

  const configuredDatabaseUrl = parseUrl(databaseUrl, "DATABASE_URL");
  const configuredRedisUrl = parseUrl(redisUrl, "REDIS_URL");
  const configuredDatabaseHost = configuredDatabaseUrl.hostname.toLowerCase();
  const configuredRedisHost = configuredRedisUrl.hostname.toLowerCase();

  const allowedDatabaseHosts = new Set([
    "test-postgres",
    "localhost",
    "127.0.0.1",
  ]);
  const allowedRedisHosts = new Set([
    "test-redis",
    "localhost",
    "127.0.0.1",
  ]);

  if (
    !allowedDatabaseHosts.has(expectedDatabaseHost) ||
    !allowedRedisHosts.has(expectedRedisHost)
  ) {
    throw new Error(
      "Test environment safety check failed: TEST_DATABASE_HOST or TEST_REDIS_HOST is not approved",
    );
  }

  if (
    configuredDatabaseHost !== expectedDatabaseHost ||
    configuredRedisHost !== expectedRedisHost
  ) {
    throw new Error(
      "Test environment safety check failed: DATABASE_URL and REDIS_URL must match TEST_DATABASE_HOST and TEST_REDIS_HOST",
    );
  }

  if (
    expectedDatabaseHost === productionDatabaseHost ||
    expectedRedisHost === productionRedisHost
  ) {
    throw new Error(
      "Test environment safety check failed: test hosts must differ from production hosts",
    );
  }

  const configuredDatabaseName = decodeURIComponent(
    configuredDatabaseUrl.pathname.replace(/^\//, ""),
  );

  if (configuredDatabaseName !== expectedDatabaseName) {
    throw new Error(
      "Test environment safety check failed: DATABASE_URL database name does not match TEST_DATABASE_NAME",
    );
  }

  if (
    !["postgres:", "postgresql:"].includes(configuredDatabaseUrl.protocol) ||
    !["redis:", "rediss:"].includes(configuredRedisUrl.protocol)
  ) {
    throw new Error(
      "Test environment safety check failed: unsupported database or Redis URL protocol",
    );
  }
}

// Production must never boot with sample credentials, weak JWT secrets, or
// an insecure/wildcard browser origin configuration.
if (nodeEnv === "production") {
  const accessSecret = process.env.JWT_ACCESS_SECRET!.trim();
  const refreshSecret = process.env.JWT_REFRESH_SECRET!.trim();
  const adminPassword = process.env.DEFAULT_ADMIN_PASSWORD!.trim();
  const origins = process.env.CORS_ORIGINS!
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  const placeholderSecret = (value: string) =>
    /^(your-|replace-with|change-this|password$|secret$)/i.test(value);
  const placeholderPassword =
    /^(change-this|password$|replace-with)/i.test(adminPassword);

  if (
    accessSecret.length < 32 ||
    refreshSecret.length < 32 ||
    placeholderSecret(accessSecret) ||
    placeholderSecret(refreshSecret) ||
    placeholderPassword
  ) {
    throw new Error(
      "Production security configuration is invalid: use strong, unique JWT secrets and a non-placeholder admin password",
    );
  }

  if (accessSecret === refreshSecret) {
    throw new Error(
      "Production security configuration is invalid: access and refresh JWT secrets must differ",
    );
  }

  if (adminPassword.length < 12) {
    throw new Error(
      "Production security configuration is invalid: DEFAULT_ADMIN_PASSWORD must be at least 12 characters",
    );
  }

  if (
    origins.length === 0 ||
    origins.includes("*") ||
    origins.some((origin) => {
      try {
        const parsedOrigin = new URL(origin);
        return parsedOrigin.protocol !== "https:" || parsedOrigin.origin !== origin;
      } catch {
        return true;
      }
    })
  ) {
    throw new Error(
      "Production security configuration is invalid: CORS_ORIGINS must contain only valid HTTPS origins and must not use a wildcard",
    );
  }
}

const parsePositiveNumber = (
  value: string | undefined,
  fallback: number,
  name: string,
): number => {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid environment variable: ${name}`);
  }

  return parsed;
};

const parsePositiveDecimalString = (
  value: string | undefined,
  fallback: string,
  name: string,
): string => {
  const normalized = value?.trim() || fallback;

  if (
    !/^\d+(\.\d{1,8})?$/.test(normalized) ||
    /^0+(\.0+)?$/.test(normalized)
  ) {
    throw new Error(
      `Invalid environment variable: ${name}`,
    );
  }

  return normalized;
};

const parseTimeZone = (
  value: string | undefined,
  fallback: string,
  name: string,
): string => {
  const timeZone = value?.trim() || fallback;

  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format();
  } catch {
    throw new Error(`Invalid environment variable: ${name}`);
  }

  return timeZone;
};

export const env = {
  nodeEnv,
  // ==========================================
  // SERVER
  // ==========================================

  port: parsePositiveNumber(
    process.env.PORT,
    5000,
    "PORT",
  ),

  // ==========================================
  // DATABASE
  // ==========================================

  // Keep this because existing project code uses env.databaseUrl
  databaseUrl,

  database: {
    url: databaseUrl,

    pool: {
      // Keep the test pool smaller to reduce connection pressure on Neon
      // during the sequential integration-test suite. Production retains 10.
      max: parsePositiveNumber(
        process.env.DATABASE_POOL_MAX,
        nodeEnv === "test" ? 5 : 10,
        "DATABASE_POOL_MAX",
      ),
    },

    transaction: {
      maxWaitMs: parsePositiveNumber(
        process.env.DATABASE_TX_MAX_WAIT_MS,
        2000,
        "DATABASE_TX_MAX_WAIT_MS",
      ),

      timeoutMs: parsePositiveNumber(
        process.env.DATABASE_TX_TIMEOUT_MS,
        5000,
        "DATABASE_TX_TIMEOUT_MS",
      ),
    },
  },

  // ==========================================
  // REDIS
  // ==========================================

  redisUrl,

  test: {
    databaseName: nodeEnv === "test" ? process.env.TEST_DATABASE_NAME!.trim() : undefined,
    databaseHost: nodeEnv === "test" ? process.env.TEST_DATABASE_HOST!.trim().toLowerCase() : undefined,
    redisHost: nodeEnv === "test" ? process.env.TEST_REDIS_HOST!.trim().toLowerCase() : undefined,
  },

  // ==========================================
  // JWT
  // ==========================================

  jwtAccessSecret: process.env.JWT_ACCESS_SECRET!,

  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET!,

  // ==========================================
  // DEFAULT ADMIN
  // ==========================================

  defaultAdminEmail: process.env.DEFAULT_ADMIN_EMAIL!,

  defaultAdminPassword: process.env.DEFAULT_ADMIN_PASSWORD!,

  // ==========================================
  // CORS
  // ==========================================

  corsOrigins: process.env.CORS_ORIGINS!
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),

  // ==========================================
  // EMAIL / SMTP
  // ==========================================

  email: {
    smtpHost: process.env.SMTP_HOST!,

    smtpPort: parsePositiveNumber(
      process.env.SMTP_PORT,
      587,
      "SMTP_PORT",
    ),

    smtpUser: process.env.SMTP_USER!,

    smtpPassword: process.env.SMTP_PASSWORD!,

    from: process.env.EMAIL_FROM!,

    fromName:
      process.env.EMAIL_FROM_NAME?.trim() || "Banking Platform",
  },

  // ==========================================
  // BODY SIZE
  // ==========================================

  bodySizeLimit:
    process.env.BODY_SIZE_LIMIT?.trim() || "1mb",

  // ==========================================
  // OBSERVABILITY / PERFORMANCE
  // ==========================================
  observability: {
    slowQueryThresholdMs: parsePositiveNumber(
      process.env.SLOW_QUERY_THRESHOLD_MS,
      100,
      "SLOW_QUERY_THRESHOLD_MS",
    ),
  },

  // ==========================================
  // RATE LIMITING
  // ==========================================

  rateLimit: {
    general: {
      windowMs:
        Number(process.env.GENERAL_RATE_LIMIT_WINDOW_MS) ||
        15 * 60 * 1000,

      max:
        Number(process.env.GENERAL_RATE_LIMIT_MAX) ||
        100,
    },

    auth: {
      windowMs:
        Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) ||
        15 * 60 * 1000,

      max:
        Number(process.env.AUTH_RATE_LIMIT_MAX) ||
        10,

      loginIpMax:
        Number(process.env.LOGIN_IP_RATE_LIMIT_MAX) ||
        50,

      sessionMax:
        Number(process.env.SESSION_RATE_LIMIT_MAX) ||
        60,
    },

    otp: {
      windowMs:
        Number(process.env.OTP_RATE_LIMIT_WINDOW_MS) ||
        10 * 60 * 1000,

      max:
        Number(process.env.OTP_RATE_LIMIT_MAX) ||
        5,
    },
    transfer: {
      windowMs:
        Number(process.env.TRANSFER_RATE_LIMIT_WINDOW_MS) ||
        15 * 60 * 1000,

      max:
        Number(process.env.TRANSFER_RATE_LIMIT_MAX) ||
        20,
    },
    transactionHistory: {
      windowMs:
        Number(process.env.TRANSACTION_HISTORY_RATE_LIMIT_WINDOW_MS) ||
        15 * 60 * 1000,

      max:
        Number(process.env.TRANSACTION_HISTORY_RATE_LIMIT_MAX) ||
        60,
    },
  },

  // ==========================================
  // BACKGROUND JOBS
  // ==========================================

  backgroundJobs: {
    outboxPollIntervalMs: parsePositiveNumber(
      process.env.OUTBOX_POLL_INTERVAL_MS,
      1000,
      "OUTBOX_POLL_INTERVAL_MS",
    ),
    outboxBatchSize: parsePositiveNumber(
      process.env.OUTBOX_BATCH_SIZE,
      50,
      "OUTBOX_BATCH_SIZE",
    ),
    riskAnalysis: {
      windowMinutes: parsePositiveNumber(
        process.env.RISK_ANALYSIS_WINDOW_MINUTES,
        60,
        "RISK_ANALYSIS_WINDOW_MINUTES",
      ),
      maxTransfersPerWindow: parsePositiveNumber(
        process.env.RISK_ANALYSIS_MAX_TRANSFERS_PER_WINDOW,
        10,
        "RISK_ANALYSIS_MAX_TRANSFERS_PER_WINDOW",
      ),
    },
    dailyReportCron: process.env.DAILY_REPORT_CRON?.trim() || "0 1 * * *",
  },

  // ==========================================
  // WITHDRAWAL
  // ==========================================

  // Customer currency exchange limits, both measured in BDT.
  fx: {
    maxAmountBdt: parsePositiveDecimalString(
      process.env.FX_MAX_AMOUNT_BDT,
      "100000.00",
      "FX_MAX_AMOUNT_BDT",
    ),
    dailyLimitBdt: parsePositiveDecimalString(
      process.env.FX_DAILY_LIMIT_BDT,
      "200000.00",
      "FX_DAILY_LIMIT_BDT",
    ),
    // An FX approval at or above this value can only be given by a super admin.
    superApprovalBdt: parsePositiveDecimalString(
      process.env.FX_SUPER_APPROVAL_BDT,
      "500000.00",
      "FX_SUPER_APPROVAL_BDT",
    ),
    approvalValidHours: Number(parsePositiveDecimalString(
      process.env.FX_APPROVAL_VALID_HOURS,
      "72",
      "FX_APPROVAL_VALID_HOURS",
    )),
  },

  withdrawal: {
    maxAmount: parsePositiveDecimalString(
      process.env.WITHDRAWAL_MAX_AMOUNT,
      "50000.00",
      "WITHDRAWAL_MAX_AMOUNT",
    ),
    // A withdrawal at or above this amount (in BDT) is decided by a super admin.
    // Without its own value it follows the risk review limit.
    superAdminMinBdt: parsePositiveDecimalString(
      process.env.WITHDRAWAL_SUPER_ADMIN_MIN_BDT || process.env.RISK_SUPER_ADMIN_MIN_BDT,
      "500000.00",
      "WITHDRAWAL_SUPER_ADMIN_MIN_BDT",
    ),
  },

  // ==========================================
  // PHASE 27 — TRANSACTION LIMITS
  // ==========================================

  monitoring: {
    // How often the worker looks for transactions that have no event yet.
    sweepSeconds: Number(parsePositiveDecimalString(process.env.MONITORING_SWEEP_SECONDS, "30", "MONITORING_SWEEP_SECONDS")),
    // How far back the sweep looks, so a stopped worker can catch up.
    lookbackHours: Number(parsePositiveDecimalString(process.env.MONITORING_SWEEP_LOOKBACK_HOURS, "72", "MONITORING_SWEEP_LOOKBACK_HOURS")),
    // Leaves the faster outbox path time to record a new transfer first.
    settleSeconds: 15,
  },

  riskReview: {
    // A held transfer at or above this amount (in BDT) needs a super admin.
    superAdminMinBdt: parsePositiveDecimalString(process.env.RISK_SUPER_ADMIN_MIN_BDT, "500000.00", "RISK_SUPER_ADMIN_MIN_BDT"),
  },

  riskAnalyst: {
    // A held transfer at or above this amount (in BDT) needs an admin.
    maxDecisionBdt: parsePositiveDecimalString(process.env.RISK_ANALYST_MAX_DECISION_BDT, "100000.00", "RISK_ANALYST_MAX_DECISION_BDT"),
  },

  transactionLimits: {
    timeZone: parseTimeZone(
      process.env.TRANSACTION_LIMIT_TIME_ZONE,
      "Asia/Dhaka",
      "TRANSACTION_LIMIT_TIME_ZONE",
    ),
    dailyWithdrawalLimit: parsePositiveDecimalString(
      process.env.DAILY_WITHDRAWAL_LIMIT,
      "100000.00",
      "DAILY_WITHDRAWAL_LIMIT",
    ),
    dailyTransferLimit: parsePositiveDecimalString(
      process.env.DAILY_TRANSFER_LIMIT,
      "25000.00",
      "DAILY_TRANSFER_LIMIT",
    ),
    transferMaxAmount: parsePositiveDecimalString(
      process.env.TRANSFER_MAX_AMOUNT,
      "50000.00",
      "TRANSFER_MAX_AMOUNT",
    ),
    transferMinAmount: parsePositiveDecimalString(
      process.env.TRANSFER_MIN_AMOUNT,
      "1.00",
      "TRANSFER_MIN_AMOUNT",
    ),
  },
};
