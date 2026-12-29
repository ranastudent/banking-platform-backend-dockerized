-- Customers may choose to confirm every sign-in with an emailed code (staff always do).
ALTER TABLE "users" ADD COLUMN "two_factor_enabled" BOOLEAN NOT NULL DEFAULT false;
