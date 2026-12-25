-- Last line of defence: the database itself refuses a negative balance, even if
-- application code has a bug. (Prisma schema cannot express CHECK constraints.)
ALTER TABLE "account_balances"
  ADD CONSTRAINT "account_balances_available_non_negative" CHECK ("available_balance" >= 0),
  ADD CONSTRAINT "account_balances_locked_non_negative" CHECK ("locked_balance" >= 0);

ALTER TABLE "currency_reserves"
  ADD CONSTRAINT "currency_reserves_available_non_negative" CHECK ("available_reserve" >= 0),
  ADD CONSTRAINT "currency_reserves_locked_non_negative" CHECK ("locked_reserve" >= 0),
  ADD CONSTRAINT "currency_reserves_minimum_non_negative" CHECK ("minimum_reserve" >= 0);
