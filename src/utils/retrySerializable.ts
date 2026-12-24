const isWriteConflict = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const { code, message, meta } = error as { code?: string; message?: string; meta?: unknown };
  return code === "P2034" ||
    /40001|40P01|could not serialize|deadlock detected|TransactionWriteConflict/i
      .test(`${message ?? ""} ${JSON.stringify(meta ?? {})}`);
};

/** Re-runs a whole SERIALIZABLE transaction that PostgreSQL rolled back. */
export const retrySerializable = async <T>(operation: () => Promise<T>, attempts = 4): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !isWriteConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 25));
    }
  }
};
