import { Router } from "express";

import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";

import {
  changePassword,
  getMyProfile,
  updateMyProfile,
  updateTwoFactor,
} from "../controllers/user.controller";

import { changePasswordSchema, twoFactorSchema, updateMyProfileSchema } from "../schemas/user.schema";
import { passwordResetRateLimiter } from "../../middleware/rateLimiter";
import devicesRoutes from "./devices.routes";

const router = Router();

router.get(
  "/me",
  authenticate,
  getMyProfile,
);

router.patch(
  "/me",
  authenticate,
  validate({
    body: updateMyProfileSchema,
  }),
  updateMyProfile,
);

// Both need the current password; limited like password resets against guessing.
router.post("/me/password", authenticate, passwordResetRateLimiter, validate({ body: changePasswordSchema }), changePassword);
router.patch("/me/two-factor", authenticate, passwordResetRateLimiter, validate({ body: twoFactorSchema }), updateTwoFactor);

router.use(devicesRoutes);

export default router;