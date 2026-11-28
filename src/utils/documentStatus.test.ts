import { describe, expect, it } from "vitest";
import { effectiveDocumentStatus } from "./documentStatus";

describe("effectiveDocumentStatus", () => {
  it("preserves draft status when a normal edit omits status", () => {
    expect(effectiveDocumentStatus(undefined, "DRAFT")).toBe("DRAFT");
  });

  it("preserves draft status when status is explicitly unchanged", () => {
    expect(effectiveDocumentStatus("DRAFT", "DRAFT")).toBe("DRAFT");
  });

  it("detects an explicit transition out of draft", () => {
    expect(effectiveDocumentStatus("ISSUED", "DRAFT")).toBe("ISSUED");
  });
});
