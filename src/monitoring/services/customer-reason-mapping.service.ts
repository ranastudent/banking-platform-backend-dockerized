export type Locale = "en" | "bn";

export interface CustomerReasonDetail {
  label: string;
  message: string;
  actionHint: string;
}

const REASON_COPY: Record<
  string,
  {
    en: { label: string; message: string; actionHint: string };
    bn: { label: string; message: string; actionHint: string };
  }
> = {
  LARGE_TRANSFER: {
    en: {
      label: "Unusually large amount",
      message: "The transaction amount is higher than your usual transfer pattern.",
      actionHint: "Confirm the transfer amount and recipient before trying again.",
    },
    bn: {
      label: "অস্বাভাবিক বড় অঙ্ক",
      message: "লেনদেনের পরিমাণ আপনার স্বাভাবিক লেনদেনের তুলনায় বেশি।",
      actionHint: "পুনরায় চেষ্টা করার আগে পরিমাণ ও প্রাপক নিশ্চিত করুন।",
    },
  },
  NEW_BENEFICIARY: {
    en: {
      label: "New recipient",
      message: "You have not sent money to this recipient before.",
      actionHint: "Verify the recipient details before approving.",
    },
    bn: {
      label: "নতুন প্রাপক",
      message: "আপনি এই প্রাপককে আগে টাকা পাঠাননি।",
      actionHint: "অনুমোদনের আগে প্রাপকের তথ্য যাচাই করুন।",
    },
  },
  TRANSFER_VELOCITY: {
    en: {
      label: "Frequent transfer attempts",
      message: "Several transfer attempts were detected within a short period.",
      actionHint: "Wait a few minutes before submitting another transfer.",
    },
    bn: {
      label: "অল্প সময়ে একাধিক চেষ্টা",
      message: "অল্প সময়ে একাধিক লেনদেনের চেষ্টা শনাক্ত হয়েছে।",
      actionHint: "আরেকটি লেনদেন করার আগে কয়েক মিনিট অপেক্ষা করুন।",
    },
  },
  RECENT_FAILED_ATTEMPTS: {
    en: {
      label: "Recent failed attempts",
      message: "Several recent transfer attempts were unsuccessful.",
      actionHint: "Check your balance and transfer details before retrying.",
    },
    bn: {
      label: "সাম্প্রতিক ব্যর্থ চেষ্টা",
      message: "সম্প্রতি কয়েকটি লেনদেনের চেষ্টা সফল হয়নি।",
      actionHint: "পুনরায় চেষ্টার আগে ব্যালেন্স ও তথ্য যাচাই করুন।",
    },
  },
  UNUSUAL_TRANSFER_PATTERN: {
    en: {
      label: "Unusual activity pattern",
      message: "This transaction differs from your recent account activity.",
      actionHint: "Confirm whether you initiated this transfer.",
    },
    bn: {
      label: "অস্বাভাবিক কার্যক্রম",
      message: "এই লেনদেনটি আপনার সাম্প্রতিক অ্যাকাউন্ট কার্যক্রমের তুলনায় ভিন্ন।",
      actionHint: "লেনদেনটি আপনি নিজে করেছেন কি না নিশ্চিত করুন।",
    },
  },
  SECURITY_REVIEW: {
    en: {
      label: "Security review",
      message: "This transaction requires an additional security review.",
      actionHint: "Wait for our review or contact support if urgent.",
    },
    bn: {
      label: "নিরাপত্তা যাচাই",
      message: "এই লেনদেনের জন্য অতিরিক্ত নিরাপত্তা যাচাই প্রয়োজন।",
      actionHint: "যাচাই শেষ হওয়া পর্যন্ত অপেক্ষা করুন অথবা সাপোর্টে যোগাযোগ করুন।",
    },
  },
  MONITORING_REVIEW: {
    en: {
      label: "Post-transaction monitoring",
      message: "Subsequent security monitoring identified activity that needs review.",
      actionHint: "Review your recent account activity and report anything unfamiliar.",
    },
    bn: {
      label: "পরবর্তী নিরাপত্তা পর্যবেক্ষণ",
      message: "পরবর্তী নিরাপত্তা পর্যবেক্ষণে এমন কার্যক্রম শনাক্ত হয়েছে, যা পর্যালোচনা প্রয়োজন।",
      actionHint: "আপনার সাম্প্রতিক কার্যক্রম দেখুন এবং সন্দেহজনক কিছু হলে রিপোর্ট করুন।",
    },
  },
};

export const extractReasonCodes = (reasons: unknown): string[] => {
  if (!Array.isArray(reasons)) return [];
  return reasons
    .flatMap((item: any) => {
      if (typeof item === "string") return [item.toUpperCase()];
      if (item && typeof item === "object" && typeof item.ruleId === "string") return [item.ruleId.toUpperCase()];
      return [];
    })
    .filter((code) => Object.prototype.hasOwnProperty.call(REASON_COPY, code));
};

export const mapCustomerReasons = (reasons: unknown, locale: Locale = "en"): string[] => {
  const codes = extractReasonCodes(reasons);
  const messages = codes.map((code) => REASON_COPY[code][locale].message);
  if (messages.length) return [...new Set(messages)];
  return [REASON_COPY.SECURITY_REVIEW[locale].message];
};

export const mapCustomerReasonDetails = (reasons: unknown, locale: Locale = "en"): CustomerReasonDetail[] => {
  const codes = [...new Set(extractReasonCodes(reasons))];
  const resolved = codes.length ? codes : ["SECURITY_REVIEW"];
  // Internal rule codes are never sent to customers.
  return resolved.map((code) => ({ ...REASON_COPY[code][locale] }));
};
