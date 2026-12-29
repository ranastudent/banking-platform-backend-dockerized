# Banking Platform Backend

REST API for a multi-currency banking application, built with Node.js, TypeScript, PostgreSQL and Redis. It covers accounts, money movement, foreign exchange, role based back office operations, rule based risk checks and a fraud model running in shadow mode.

> **Portfolio project.** It does not handle real money. Payment providers run in mock or test mode, and it has not had a security or compliance audit.

## Try the demo

**Live demo:** https://banking-platform-jm85.onrender.com (API: https://banking-platform-backend-dockerized.onrender.com/health)

The free host sleeps when idle, so the first visit can take about a minute to load.

On the sign-in page, click a role under **Explore the demo**, or type an email and the password below.

**Password for every demo account:** `Demo-Visitor-2026`

| Role | Email | What to look at |
|---|---|---|
| Customer | `ayesha@demo.example` | Accounts, transfers, withdrawals, currency exchange |
| Customer | `tanvir@demo.example` | Second customer, to send money between |
| Customer | `nusrat@demo.example` | Third customer |
| Admin | `admin1@demo.example` | Approvals, users, currencies, exchange rates |
| Admin | `admin2@demo.example` | Second admin; approves the Super Admin's change requests |
| Super Admin | `superadmin@demo.example` | Approves the admins' change requests and large held transfers; manages staff |
| Risk Analyst | `analyst1@demo.example` | Fraud alerts, cases, held transfers |
| Risk Analyst | `analyst2@demo.example` | Second analyst |
| Support | `support1@demo.example` | Customer assistance |
| Support | `support2@demo.example` | Second support agent |
| Auditor | `auditor1@demo.example` | Read-only records and audit log |
| Auditor | `auditor2@demo.example` | Second auditor |

Staff sign-in and money movements ask for a 6-digit code. For demo accounts it is not emailed: open **Demo inbox** at the bottom right and copy it from there.

Exchange-rate, reserve and other back-office change requests always need a second person. A request from an ordinary admin is decided by the Super Admin, and a request from the Super Admin is decided by another admin. To try a transfer, the sign-in page lists each demo customer's account number, and the transfer form offers them as recipients.

Something to try: send money between two customers, then sign in as a Risk Analyst or Admin and review the held transfers.

Deposits work with a built-in payment simulator: choose bKash, Nagad, Rocket, card or Wise, then press **Simulate success**.

Try anything, including staff and currency changes. **Reset demo** at the top restores the sample data; it also happens after 30 minutes without changes.

These are public demo accounts with no real money. Please do not enter real personal information.

## Features

- **Accounts and money movement:** internal and external transfers, deposits, withdrawals, beneficiaries and transaction history.
- **Financial integrity:** balance locking with a fixed lock order, ledger entries, idempotency keys and database constraints against negative balances.
- **Foreign exchange:** currencies, exchange rates, reserves and approval workflows.
- **Authentication:** JWT access and refresh tokens, email OTP, token revocation and rate limiting.
- **Roles:** Customer, Support, Auditor (read only), Risk Analyst, Admin and Super Admin.
- **Two person approval:** sensitive administrative changes need a second admin.
- **Risk and fraud:** rule based risk scoring, held transfers, alerts, cases, account freeze requests, customer appeals and security incidents.
- **Audit:** audit logs for administrative and data access actions.

## Tech stack

| Area | Technology |
|---|---|
| Runtime | Node.js 22, TypeScript (ES modules), Express 5 |
| Data | PostgreSQL 17, Prisma 7 |
| Cache and queues | Redis 7, BullMQ |
| Validation and security | Zod, Helmet, bcrypt, JWT |
| Fraud scoring | Python, FastAPI, ONNX Runtime |
| Testing | Vitest, Supertest, k6 |
| Delivery | Docker Compose, GitHub Actions |

## Architecture

```text
Client ──► API (Express) ──► PostgreSQL
               │                 ▲
               ▼                 │
             Redis ──► Worker (BullMQ, outbox, monitoring)
                                 │
                                 ▼
                       ML service (shadow scoring)
```

The API writes follow-up work to an outbox table in the same database transaction as the change itself. The worker publishes it, sends notifications, runs monitoring and requests fraud scores, so a slow or unavailable dependency does not delay a transfer.

## Getting started

### Prerequisites

- Docker Desktop with Docker Compose
- Node.js 22.18+ and npm 10+ (only to run the API outside Docker)

### 1. Configure the environment

Create `.env.docker` in the project root. Never commit it.

```dotenv
NODE_ENV=development
PORT=5000

POSTGRES_PASSWORD=<database password>
TEST_POSTGRES_PASSWORD=<test database password>
DATABASE_URL=postgresql://banking_app:<database password>@postgres:5432/banking_dev?schema=public
REDIS_URL=redis://redis:6379/0

JWT_ACCESS_SECRET=<random string, 32+ characters>
JWT_REFRESH_SECRET=<a different random string, 32+ characters>
CORS_ORIGINS=http://localhost:5173

SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_USER=local
SMTP_PASSWORD=local
EMAIL_FROM=no-reply@example.test

PAYMENT_PROVIDER_MODE=mock
PAYMENT_SIMULATOR_ENABLED=true

# Seeded staff accounts (passwords need 12+ characters)
DEFAULT_ADMIN_EMAIL=admin@example.test
DEFAULT_ADMIN_PASSWORD=<password>
SECOND_ADMIN_EMAIL=admin2@example.test
SECOND_ADMIN_PASSWORD=<password>
DEFAULT_SUPPORT_EMAIL=support@example.test
DEFAULT_SUPPORT_PASSWORD=<password>
DEFAULT_AUDITOR_EMAIL=auditor@example.test
DEFAULT_AUDITOR_PASSWORD=<password>
RISK_ANALYST_EMAIL=analyst@example.test
RISK_ANALYST_PASSWORD=<password>
```

### 2. Start the stack

```bash
docker compose --env-file .env.docker up -d --build
docker compose --env-file .env.docker ps
```

Migrations run before the API and worker start. `docker-compose.override.yml` is loaded automatically and adds the ML service.

### 3. Seed development data

```bash
docker compose --env-file .env.docker --profile seed run --rm --build -e DOCKERIZED=true seed
```

The seed only runs in a Dockerized development environment.

| Service | Address |
|---|---|
| API | `http://127.0.0.1:5000/api/v1` |
| Health and readiness | `/health`, `/ready` |
| API documentation (Swagger, not in production) | `http://127.0.0.1:5000/api-docs` |
| Mailpit, for OTP and other email | `http://127.0.0.1:8025` |
| PostgreSQL | `127.0.0.1:5433` |
| Redis | `127.0.0.1:6381` |

### Running the API on the host

```bash
docker compose --env-file .env.docker up -d postgres redis mailpit
npm ci
npx prisma generate
npx prisma migrate deploy
npm run dev
npx tsx src/jobs/worker.ts   # in a second terminal
```

For this mode, create a `.env` with the same variables, using `localhost:5433` for PostgreSQL, `localhost:6381` for Redis and `localhost` for SMTP.

## Setting up a new server

The development seed does not run in production. After applying the migrations, run this once, with `DEFAULT_ADMIN_EMAIL` and `DEFAULT_ADMIN_PASSWORD` set:

```bash
npx prisma migrate deploy
npm run bootstrap:admin        # in the Docker image as well
```

It creates the five supported currencies, their empty reserves and one Super Admin. Running it again changes no existing account. Then:

1. Sign in as the Super Admin. Sign-in codes are sent by email, so SMTP must already work.
2. In Staff Management, create a second admin and the other staff. Each sets a password with "Forgot password".
3. Add exchange rates. Changes that need approval are confirmed by the second admin.

Production requires HTTPS origins in `CORS_ORIGINS`. The mock payment provider stays off in production unless `DEMO_MODE=true`, and then only demo accounts can use it.

### Single-service hosting

Where a free plan allows only one service and no separate worker, set the start command to `node scripts/start-free-host.mjs`. It applies migrations, creates the currencies and first super admin if missing, and runs the API and worker in one process. A service that sleeps when idle also pauses the scheduled jobs.

## Demo mode

For a public portfolio deployment, `DEMO_MODE=true` adds ready-made accounts for every role with one-click sign-in. Their one-time codes appear in an on-screen demo inbox instead of being emailed. Visitors may try staff, user-status, currency and other back office changes; only their own profile and password changes are turned off. The owner (a Super Admin that is not a demo account) cannot be blocked or suspended. All other accounts keep the normal rules.

For simulated deposits also set `DEPOSIT_EXTERNAL_ENABLED=true`, `PAYMENT_SIMULATOR_ENABLED=true` and `PAYMENT_PROVIDER_MODE=mock`.

> **`DEMO_RESET_ENABLED=true` empties the database.** It keeps only the owner and rebuilds the sample data on the **Reset demo** button, when the service starts, and after 30 minutes without changes. Set it only for a throwaway demonstration database.

The single-service start script creates and repairs the demo data on every start. With Docker Compose, run `node dist/scripts/seed-demo.js` in the backend container. `DEMO_PASSWORD` overrides the published demo password. Demo staff can see the data of anyone who registers, so keep it on a demonstration database only. Allow for many visitors with `GENERAL_RATE_LIMIT_MAX=2000`.

## Configuration

Common optional settings. See `src/config/env.ts` for validation and defaults.

| Variable | Purpose |
|---|---|
| `TRANSFER_MIN_AMOUNT`, `TRANSFER_MAX_AMOUNT` | Per transfer limits |
| `DAILY_TRANSFER_LIMIT`, `DAILY_WITHDRAWAL_LIMIT` | Daily limits in BDT |
| `TRANSACTION_LIMIT_TIME_ZONE` | Business time zone, for example `Asia/Dhaka` |
| `RISK_ANALYST_MAX_DECISION_BDT` | Held transfers below this can be decided by an analyst |
| `RISK_SUPER_ADMIN_MIN_BDT` | Held transfers from this amount need a Super Admin |
| `TRANSACTION_OTP_REQUIRED`, `STAFF_LOGIN_OTP_REQUIRED` | OTP requirements |
| `TRUST_PROXY` | Number of reverse proxies in front of the API |
| `FRAUD_MODEL_INFERENCE_URL` | ML service endpoint (set by the Compose override) |
| `FRAUD_MODEL_BDT_PER_UNIT` | Amount scaling for the model, default `120` |

## Fraud model (shadow mode)

`ml-service/` serves a pre-trained ONNX model, [`MuhFawad1/fraud-scoring-model`](https://huggingface.co/MuhFawad1/fraud-scoring-model) (MIT licence). Outgoing transactions are scored and the result is stored next to the rule engine's decision. A score **never** holds money, raises an alert or notifies a customer.

To enable it, an admin registers the running model on the Fraud Models page, then validates, approves and deploys it. A second admin confirms approval and deployment.

Limitations:

- The author trained the model on synthetic card data and does not offer it for real payment decisions. Its accuracy on this application has not been measured.
- It can score small, rapid transfers as highly suspicious (false positives).
- Location and merchant category inputs are always zero, because the application does not collect them.

## Testing

Tests use a separate PostgreSQL database and Redis. Create `.env.test` with test-only values (never point it at development or production data). Besides the variables above it needs `TEST_DATABASE_NAME`, `TEST_DATABASE_HOST`, `TEST_REDIS_HOST`, `PRODUCTION_DATABASE_HOST` and `PRODUCTION_REDIS_HOST`, which guard against running tests on real data; `.github/workflows/ci.yml` shows a complete example. Then run:

```bash
docker compose --env-file .env.docker --profile test run --rm --build test-runner
```

`npm run typecheck` checks types, and `k6/` holds load test scripts.

## Project structure

```text
src/
  auth/ account/ user/          identity and accounts
  transaction/ deposits/        money movement and providers
  admin/ support/ auditor/      back office APIs
  risk/ monitoring/             risk rules, investigation, fraud scoring
  jobs/ notifications/          background processing
  middleware/ config/ utils/    cross-cutting concerns
  tests/                        integration and unit tests
prisma/                         schema, migrations and seed
ml-service/                     fraud scoring service
docs/openapi.json               API specification
```

## Database changes

Apply committed migrations with `npx prisma migrate deploy`. Do not run `prisma migrate reset` or `db push` against a database that holds data.
