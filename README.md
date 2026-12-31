# Banking Platform Backend

REST API for a multi-currency banking application, built with Node.js, TypeScript, PostgreSQL and Redis. It covers accounts, money movement, foreign exchange, role based back office operations, rule based risk checks and a fraud model running in shadow mode.

> **Portfolio project.** It does not handle real money. Payment providers run in mock or test mode, and it has not had a security or compliance audit.

## Try the demo

**Live demo:** https://fintech-portfolio-demo.onrender.com (API: https://banking-platform-backend-dockerized.onrender.com/health)

**On a phone:** open the live demo link and install it as an app (PWA). On Android use **Install app**; on iPhone use **Share**, then **Add to Home Screen**.

**Android app (APK):** [download bank-demo.apk](https://fintech-portfolio-demo.onrender.com/downloads/bank-demo.apk)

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

Staff sign-in and money movements ask for a 6-digit code (customers can turn it on for sign-in too). For demo accounts it is not emailed: open **Demo inbox** at the bottom right and copy it from there.

New here? Follow the [guided tour](#guided-tour-for-recruiters-and-reviewers-about-15-minutes) below.

Exchange-rate, reserve, user block and other back-office change requests always need a second person. A request from an ordinary admin is decided by the Super Admin, and a request from the Super Admin is decided by another admin. To try a transfer, the sign-in page lists each demo customer's account number, and the transfer form offers them as recipients.

Something to try: send money between two customers, then sign in as a Risk Analyst or Admin and review the held transfers.

Deposits work with a built-in payment simulator: choose bKash, Nagad, Rocket, card or Wise, then press **Simulate success**. This also works for an account you register with your own email. Such accounts are removed when the demo is reset.

Try anything, including staff and currency changes. **Reset demo** at the top restores the sample data; it also happens after 30 minutes without changes.

These are public demo accounts with no real money. Please do not enter real personal information.

## Guided tour for recruiters and reviewers (about 15 minutes)

You need nothing but a browser. Everything below happens on the live demo with test money.

**Before you start**

- Open https://fintech-portfolio-demo.onrender.com. The site, the API and the fraud model run on free servers that sleep when idle, so the first page can take about a minute. After that it is quick.
- Sign in with the role buttons under **Explore the demo** on the sign-in page. To switch role, sign out from the menu at the top right and pick another one.
- When the site asks for a 6-digit code, open **Demo inbox** at the bottom right and copy it from there. Demo codes are never emailed.
- The **বাংলা / English** button at the top switches the whole site between Bengali and English.
- **Reset demo** at the top puts the sample data back. It also happens by itself after 30 minutes without changes, so feel free to try anything.

### 1. Customer: Ayesha (about 4 minutes)

1. **Dashboard and Accounts:** balances in BDT and USD and recent activity.
2. **Deposit:** choose bKash, enter 1,000, confirm, then open the deposit and press **Simulate success**. The status becomes Settled and the balance goes up only then.
3. **Transfer:** send 250 BDT to Tanvir. It completes at once.
4. **Transfer again:** send 35,000 BDT to Nusrat. The risk rules hold it for review ("No money has been moved"). You will release it as an admin in step 3.
5. **Withdrawal:** request 1,500 BDT. Press **Send OTP**, copy the code from the demo inbox, then submit. It waits for an admin.
6. **Currency exchange:** exchange 20 USD to BDT at the live rate. Larger amounts need an **FX approval request**; send one for 50,000 BDT (purpose: Travel).
7. **Profile & settings:** the shared demo password cannot be changed, but you can turn on **sign-in codes (two-step sign-in)**. Sign out and back in to see the extra step, then turn it off again.
8. **Passkeys:** on the same page press **Add a passkey** (current password: the demo password) and confirm with Windows Hello, Touch ID, your phone or a security key. Sign out, then press **Sign in with a passkey** on the sign-in page: no password and no code. It works for staff accounts too.
9. **Signed-in devices:** the list shows each browser where you are signed in, with **This device** marked. Sign in from a second browser and sign it out from here: it is signed out at once, and a "Sign-in from a new device" email appears in the demo inbox. On the shared demo accounts you see only your own browser's sign-ins.

### 2. Risk Analyst: Analyst One (about 3 minutes)

1. **Fraud Alerts:** the 35,000 transfer raised an alert with its risk factors and score.
2. Press **Start a case**: assign it to yourself, set it to Investigating, add a note and a piece of evidence.
3. In the case press **Request freeze** on the sender's account. Nothing is frozen yet: an admin has to approve it.

### 3. Admin: Admin One (about 4 minutes)

1. **Risk Reviews:** the held 35,000 transfer shows the rules' reasons and, next to them, the **fraud model's score** (for comparison only). Press **Release** and confirm. Transfers of 40,000 BDT and more say "Needs super admin approval".
2. **Withdrawals:** approve Ayesha's 1,500, then mark it as paid.
3. **FX Approvals:** approve the 50,000 BDT request.
4. **Exchange Rates:** propose a new rate, for example EUR 131.75. It waits for a second person.
5. **Users & Status:** choose a customer, request **Blocked** and write a reason. Nothing changes yet: it goes to **Change Approvals**.

### 4. Super Admin (about 2 minutes)

1. **Change Approvals:** approve Admin One's block request and the new exchange rate. The block now takes effect, and the reason is kept in the audit log.
2. **Risk Reviews:** decide the 40,000 BDT transfer that only a super admin may decide.
3. **Staff Management:** change a staff member's role. The owner's real email is masked for demo visitors.
4. Unblock the customer again the same way (Admin Two can approve a Super Admin's request).

### 5. Support and Auditor (about 2 minutes)

1. **Support One → Customer Search:** find "Ayesha" by name, email or account number, open her transactions and **Record Help**. Forms find customers by name, email, phone or account number, so no internal ids are needed.
2. As Support, open an admin address such as `/admin/users`: it shows **Access restricted**, and the API refuses it as well.
3. **Auditor One:** every page is read only. Open **Audit Logs** to see who did what, including the actions above, and download them with **Export CSV**.

### 6. The fraud model (1 minute)

Sign in as an admin and open **Fraud Models**. A pre-trained model scores every outgoing transfer and withdrawal in **shadow mode**: it never holds money or contacts a customer. The page shows the scores, how often the model and the rules agree, and the cases where they disagree.

### What this shows technically

- **Money is handled safely:** a ledger, balance locks, idempotency keys, and database constraints against negative balances.
- **Two-person approval** for exchange rates, reserves, currency changes, model deployment and blocking or unblocking users.
- **Role-based access checked on the server**, with every staff read of customer data written to the audit log.
- **A risk engine** that holds suspicious transfers, alongside a **machine learning model** in shadow mode, so both can be compared before trusting the model.
- **Security:** passkeys (WebAuthn, phishing resistant), sign-in codes for staff (optional for customers), a list of signed-in devices with instant sign-out, new-device emails, password change that signs out every device, rate limiting and token revocation.
- **Tests:** more than 1,550 automated backend tests run against a real PostgreSQL and Redis.

## Features

- **Accounts and money movement:** internal and external transfers, deposits, withdrawals, beneficiaries and transaction history.
- **Financial integrity:** balance locking with a fixed lock order, ledger entries, idempotency keys and database constraints against negative balances.
- **Foreign exchange:** currencies, exchange rates, reserves and approval workflows.
- **Authentication:** JWT access and refresh tokens, email OTP, sign-in codes (always on for staff, optional for customers), password change that signs out every session, token revocation and rate limiting.
- **Passkeys:** sign in with a fingerprint, face or device PIN (WebAuthn via SimpleWebAuthn). Adding one asks for the password again; a passkey replaces both the password and the emailed code, for staff too. Challenges are single-use, expire after 5 minutes and are bound to the website's own address.
- **Signed-in devices:** each sign-in is a session that survives token refreshes. Users see their devices (browser, IP, method, last active), sign out one or all others, and the signed-out device loses access on its next request. A sign-in from an unknown device sends an email and an in-app alert.
- **Roles:** Customer, Support, Auditor (read only), Risk Analyst, Admin and Super Admin.
- **Two person approval:** sensitive administrative changes need a second admin, including blocking, suspending or re-activating a user (with a required reason).
- **Risk and fraud:** rule based risk scoring, held transfers, alerts, cases, account freeze requests, customer appeals and security incidents.
- **Audit:** audit logs for administrative and data access actions. Staff find customers by name, email, phone or account number (`GET /api/v1/staff/lookup/customers`); those reads are audited and masked for Support.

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

Production requires HTTPS origins in `CORS_ORIGINS`. The mock payment provider stays off in production unless `DEMO_MODE=true`, and then any signed-in customer can use it for their own deposits; no real money moves.

### Single-service hosting

Where a free plan allows only one service and no separate worker, set the start command to `node scripts/start-free-host.mjs`. It applies migrations, runs the API and worker in one process, and creates the currencies and first super admin if missing once it is listening. A service that sleeps when idle also pauses the scheduled jobs.

## Demo mode

For a public portfolio deployment, `DEMO_MODE=true` adds ready-made accounts for every role with one-click sign-in. Their one-time codes appear in an on-screen demo inbox instead of being emailed. Visitors may try staff, user-status, currency and other back office changes, turn sign-in codes on or off and add passkeys; only their own profile and password changes are turned off. On a shared demo account a visitor sees and signs out only their own browser's sessions, and new-device emails leave the IP address out. A reset removes every passkey and session. Real email addresses are masked for demo visitors, also in the audit log CSV download. The owner (a Super Admin that is not a demo account) cannot be blocked or suspended. All other accounts keep the normal rules.

For simulated deposits also set `DEPOSIT_EXTERNAL_ENABLED=true`, `PAYMENT_SIMULATOR_ENABLED=true` and `PAYMENT_PROVIDER_MODE=mock`.

> **`DEMO_RESET_ENABLED=true` empties the database.** It keeps only the owner and rebuilds the sample data on the **Reset demo** button, when the service starts after changes were made (or the sample data is a day old or from an older release), and after 30 minutes without changes. Set it only for a throwaway demonstration database.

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
| `FRAUD_MODEL_API_KEY` | Bearer key the ML service expects (`ML_API_KEY` there) |
| `FRAUD_MODEL_BDT_PER_UNIT` | Amount scaling for the model, default `120` |
| Waking the ML service | With `FRAUD_MODEL_INFERENCE_URL` set, the API pings the service when it starts and after each sign-in; `GET /api/v1/fraud-model/status` tells signed-in pages whether it is awake, and transactions it missed are scored once it answers |
| `FRAUD_MODEL_KEEP_WARM` | `false` stops the API from calling the ML service's `/health` every 10 minutes (keeps a free-plan service awake; in demo mode the first answer after a restart also registers the model if the service was asleep when the API started) |

## Fraud model (shadow mode)

`ml-service/` serves a pre-trained ONNX model, [`MuhFawad1/fraud-scoring-model`](https://huggingface.co/MuhFawad1/fraud-scoring-model) (MIT licence). Outgoing transactions are scored and the result is stored next to the rule engine's decision. A score **never** holds money, raises an alert or notifies a customer.

To enable it, an admin registers the running model on the Fraud Models page, then validates, approves and deploys it. A second admin confirms approval and deployment. In demo mode this is done automatically after every reset, and transactions booked before the model was ready are scored too. The latest score is shown on each held transfer in Risk Reviews, for comparison only. A transfer released after review is not scored a second time.

Limitations:

- The author trained the model on synthetic card data and does not offer it for real payment decisions. Its accuracy on this application has not been measured.
- It can score small, rapid transfers as highly suspicious (false positives).
- Location and merchant category inputs are always zero, because the application does not collect them.

## Testing

Tests use a separate PostgreSQL database and Redis. Create `.env.test` with test-only values (never point it at development or production data). Besides the variables above it needs `TEST_DATABASE_NAME`, `TEST_DATABASE_HOST`, `TEST_REDIS_HOST`, `PRODUCTION_DATABASE_HOST` and `PRODUCTION_REDIS_HOST`, which guard against running tests on real data; `.github/workflows/ci.yml` shows a complete example. Then run:

```bash
docker compose --env-file .env.docker --profile test run --rm --build test-runner
```

`npm run typecheck` checks types, and `k6/` holds load test scripts. Tests read settings only from `.env.test`, never from your own `.env`, so they behave the same on every machine.

### Security tests for money movements

`src/tests/regression/money-api-security.test.ts` calls every API that moves money directly, the way an attacker would without the app, and checks that the request is refused and no balance changes:

- no sign-in, or a staff account, cannot start a customer transfer or withdrawal;
- a transfer, withdrawal, exchange, external payout or simulated payout needs a one-time code checked on the server;
- a code is bound to the exact sender, receiver, amount and currency, works once, is locked after five wrong guesses, and is never sent back in an API response;
- nobody can use another customer's account, code or pending transfer.

## Passkeys

Customers and staff can add a passkey in **Profile & Settings** (the current password is required) and then sign in with **Sign in with a passkey**, with no password or emailed code. The server stores only the public key; the private key never leaves the user's device, and a passkey works only on the website it was made for, so phishing pages cannot use it. Passkeys use the request's `Origin` (which must be in `CORS_ORIGINS`) as the website, so a passkey made on `localhost` does not work on the live site. A demo reset wipes demo accounts' passkeys but keeps the owner's; a sign-in with a wiped passkey returns `PASSKEY_NOT_FOUND`, and the frontend asks the browser to forget it. The frontend README has a step-by-step guide for users.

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
