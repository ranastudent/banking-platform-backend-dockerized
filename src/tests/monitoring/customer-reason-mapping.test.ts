import { describe, expect, it } from "vitest";
import { extractReasonCodes, mapCustomerReasons } from "../../monitoring/services/customer-reason-mapping.service";

describe("customer decision reason mapping", () => {
  it("maps internal rule objects to safe English customer messages", () => {
    const reasons = [
      { ruleId: "NEW_BENEFICIARY", points: 20, evidence: { accountNumber: "sensitive" } },
      { ruleId: "LARGE_TRANSFER", points: 40, evidence: { threshold: 25000 } },
    ];
    expect(extractReasonCodes(reasons)).toEqual(["NEW_BENEFICIARY", "LARGE_TRANSFER"]);
    expect(mapCustomerReasons(reasons, "en")).toEqual([
      "You have not sent money to this recipient before.",
      "The transaction amount is higher than your usual transfer pattern.",
    ]);
  });

  it("supports Bengali localization", () => {
    expect(mapCustomerReasons([{ ruleId: "NEW_BENEFICIARY" }], "bn")).toEqual([
      "আপনি এই প্রাপককে আগে টাকা পাঠাননি।",
    ]);
  });

  it("uses a safe fallback for unknown or sensitive reasons", () => {
    expect(mapCustomerReasons([{ ruleId: "DEVICE_FINGERPRINT_MISMATCH" }], "en")).toEqual([
      "This transaction requires an additional security review.",
    ]);
  });

  it("does not expose evidence values in customer copy", () => {
    const result = mapCustomerReasons([{ ruleId: "LARGE_TRANSFER", evidence: { threshold: 1000, amount: 99999 } }], "en");
    expect(JSON.stringify(result)).not.toContain("99999");
    expect(JSON.stringify(result)).not.toContain("1000");
  });
});
