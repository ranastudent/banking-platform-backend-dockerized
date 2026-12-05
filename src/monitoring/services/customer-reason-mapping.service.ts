export type Locale = "en" | "bn";

const REASON_COPY: Record<string, { en: string; bn: string }> = {
  LARGE_TRANSFER: {
    en: "The transaction amount is higher than your usual transfer pattern.",
    bn: "লেনদেনের পরিমাণ আপনার স্বাভাবিক লেনদেনের তুলনায় বেশি।",
  },
  NEW_BENEFICIARY: {
    en: "You have not sent money to this recipient before.",
    bn: "আপনি এই প্রাপককে আগে টাকা পাঠাননি।",
  },
  TRANSFER_VELOCITY: {
    en: "Several transfer attempts were detected within a short period.",
    bn: "অল্প সময়ে একাধিক লেনদেনের চেষ্টা শনাক্ত হয়েছে।",
  },
  RECENT_FAILED_ATTEMPTS: {
    en: "Several recent transfer attempts were unsuccessful.",
    bn: "সম্প্রতি কয়েকটি লেনদেনের চেষ্টা সফল হয়নি।",
  },
  UNUSUAL_TRANSFER_PATTERN: {
    en: "This transaction differs from your recent account activity.",
    bn: "এই লেনদেনটি আপনার সাম্প্রতিক অ্যাকাউন্ট কার্যক্রমের তুলনায় ভিন্ন।",
  },
  SECURITY_REVIEW: {
    en: "This transaction requires an additional security review.",
    bn: "এই লেনদেনের জন্য অতিরিক্ত নিরাপত্তা যাচাই প্রয়োজন।",
  },
  MONITORING_REVIEW: {
    en: "Subsequent security monitoring identified activity that needs review.",
    bn: "পরবর্তী নিরাপত্তা পর্যবেক্ষণে এমন কার্যক্রম শনাক্ত হয়েছে, যা পর্যালোচনা প্রয়োজন।",
  },
};

export const extractReasonCodes = (reasons: unknown): string[] => {
  if (!Array.isArray(reasons)) return [];
  return reasons.flatMap((item: any) => {
    if (typeof item === "string") return [item.toUpperCase()];
    if (item && typeof item === "object" && typeof item.ruleId === "string") return [item.ruleId.toUpperCase()];
    return [];
  }).filter((code) => Object.prototype.hasOwnProperty.call(REASON_COPY, code));
};

export const mapCustomerReasons = (reasons: unknown, locale: Locale = "en"): string[] => {
  const codes = extractReasonCodes(reasons);
  const messages = codes.map((code) => REASON_COPY[code][locale]);
  if (messages.length) return [...new Set(messages)];
  return [REASON_COPY.SECURITY_REVIEW[locale]];
};

