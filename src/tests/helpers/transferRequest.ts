/**
 * Test adapter for the production two-step transfer OTP flow.
 *
 * Financial/API integration tests historically posted directly to
 * POST /api/v1/transfers and expected immediate execution. That endpoint now
 * requests an OTP. This adapter seeds a known, hashed OTP fixture and submits
 * the request to the real POST /api/v1/transfers/otp/verify endpoint.
 *
 * It does NOT bypass OTP verification: the production verification service
 * still checks the hash, expiry, transfer details, one-time consumption,
 * idempotency reservation, and then invokes prepareTransfer.
 */
import supertest from "supertest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { prisma } from "../../config/prisma";
import { hashOtp } from "../../auth/utils/otpHash";
import { env } from "../../config/env";

const TEST_TRANSFER_OTP = "123456";

type HeaderValue = string;

/**
 * Supertest-compatible request factory. Only the legacy direct-transfer
 * endpoint is adapted; every other route is delegated unchanged to supertest.
 */
export const requestWithTransferOtp = (app: Parameters<typeof supertest>[0]) => {
  const raw = supertest(app);

  return new Proxy(raw as any, {
    get(target, property, receiver) {
      if (property !== "post") {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }

      return (path: string) => {
        if (path !== "/api/v1/transfers") {
          return target.post(path);
        }

        const headers: Record<string, HeaderValue> = {};
        const chain = {
          set(name: string | Record<string, HeaderValue>, value?: HeaderValue) {
            if (typeof name === "string") headers[name] = value ?? "";
            else Object.assign(headers, name);
            return chain;
          },
          async send(body: Record<string, unknown>) {
            const authorization = headers.Authorization ?? headers.authorization;
            const token = typeof authorization === "string"
              ? authorization.replace(/^Bearer\s+/i, "")
              : "";
            // Decode is insufficient here: expired access tokens and refresh
            // tokens still contain a readable `sub`. Only create the OTP
            // fixture for a cryptographically valid, unexpired access token.
            let decoded: string | jwt.JwtPayload | null = null;
            try {
              decoded = token
                ? jwt.verify(token, env.jwtAccessSecret)
                : null;
            } catch {
              decoded = null;
            }
            const userId =
              decoded && typeof decoded === "object" &&
              decoded.tokenType === "access" &&
              typeof decoded.sub === "string"
                ? decoded.sub
                : null;

            // Requests without a decodable authenticated user retain the
            // actual route behavior (e.g. authentication-ordering tests).
            const hasTransferDetails =
              typeof body.senderAccount === "string" &&
              typeof body.receiverAccount === "string" &&
              typeof body.amount === "string" &&
              typeof body.currency === "string";

            // Authentication tests intentionally use valid JWTs whose
            // subject is not persisted in the test database. Do not create an
            // OTP row for a non-existent user (transfer_otps.user_id FK).
            const persistedUser = userId
              ? await prisma.user.findUnique({
                  where: { id: userId },
                  select: { id: true },
                })
              : null;

            if (!userId || !persistedUser || !hasTransferDetails) {
              let request = target.post(path);
              for (const [key, headerValue] of Object.entries(headers)) {
                request = request.set(key, headerValue);
              }
              return request.send(body);
            }

            const details = {
              senderAccount: typeof body.senderAccount === "string" ? body.senderAccount.trim() : String(body.senderAccount ?? ""),
              receiverAccount: typeof body.receiverAccount === "string" ? body.receiverAccount.trim() : String(body.receiverAccount ?? ""),
              amount: typeof body.amount === "string" ? body.amount.trim() : String(body.amount ?? ""),
              currency: typeof body.currency === "string" ? body.currency.trim().toUpperCase() : String(body.currency ?? "").trim().toUpperCase(),
              beneficiaryId: body.beneficiaryId ?? null,
            };

            const otpId = randomUUID();
            await prisma.transferOtp.create({
              data: {
                id: otpId,
                userId,
                transferDetails: details,
                otpHash: await hashOtp(TEST_TRANSFER_OTP),
                expiresAt: new Date(Date.now() + 5 * 60 * 1000),
              },
            });

            try {
              let request = target.post("/api/v1/transfers/otp/verify");
              for (const [key, headerValue] of Object.entries(headers)) {
                request = request.set(key, headerValue);
              }
              return await request.send({ ...body, otp: TEST_TRANSFER_OTP });
            } finally {
              await prisma.transferOtp.deleteMany({ where: { id: otpId } });
            }
          },
        };

        return chain;
      };
    },
  });
};
