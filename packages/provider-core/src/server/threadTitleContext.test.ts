import { describe, expect, it } from "vite-plus/test";
import { ChatAttachmentId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { formatThreadTitleContext, limitTitleMessage } from "./threadTitleContext.ts";

describe("thread title context", () => {
  it.each(["", "Ultrathink:\n"])("keeps attachments without bootstrap text (%j)", (prefix) => {
    const attachments = [
      {
        type: "image" as const,
        id: ChatAttachmentId.make("diagram"),
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 10,
      },
    ];
    const text = prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT;
    expect(formatThreadTitleContext([{ role: "user", text, attachments }])).toEqual({
      message: "USER:\n[Attachments: diagram.png]",
      attachments,
    });
    expect(formatThreadTitleContext([{ role: "user", text }])).toEqual({
      message: "",
      attachments: [],
    });
  });

  it("keeps a user's scope change despite long assistant output", () => {
    const scopeChange = `Focus on pairing expiry instead. Keep remote access working. ${"Spec detail. ".repeat(110)}`;
    const result = formatThreadTitleContext([
      { role: "user", text: "Review QR sharing" },
      { role: "assistant", text: "Old findings. ".repeat(2_000) },
      { role: "user", text: scopeChange },
      { role: "assistant", text: "Plan details. ".repeat(2_000) },
      { role: "assistant", text: "Review details. ".repeat(2_000) },
      { role: "assistant", text: "Implementation details. ".repeat(2_000) },
      {
        role: "user",
        text: "Delegated task task_1 reached a terminal state.",
        createdBy: "agent",
        creationSource: "server",
      },
      { role: "user", text: "/compact" },
      { role: "user", text: "Merge it when green." },
    ]);
    expect(result.message).not.toContain("Delegated task");
    expect(result.message).not.toContain("/compact");
    expect(
      formatThreadTitleContext([
        {
          role: "user",
          text: "Audit the reconnect backoff",
          createdBy: "agent",
          creationSource: "provider",
        },
      ]).message,
    ).toBe("USER:\nAudit the reconnect backoff");
    expect(result.message.length).toBeLessThanOrEqual(8_000);
    expect(result.message).toContain("USER:\nReview QR sharing");
    expect(result.message).toContain(`USER:\n${scopeChange.trim()}`);
    expect(result.message).toContain("USER:\nMerge it when green.");
    expect(result.message).toContain("ASSISTANT:\nImplementation details.");
  });

  it("keeps every request of a long run of detailed follow-ups", () => {
    const requests = Array.from(
      { length: 16 },
      (_, index) => `Request ${index}: ${"x".repeat(800)}`,
    );
    const result = formatThreadTitleContext([
      { role: "user", text: "Add a font picker" },
      ...requests.flatMap((text) => [
        { role: "user" as const, text },
        { role: "assistant" as const, text: "Done." },
      ]),
    ]);
    expect(result.message.length).toBeLessThanOrEqual(8_000);
    for (const index of requests.keys()) expect(result.message).toContain(`Request ${index}:`);
  });

  it("retains both ends and role labels in long user messages", () => {
    const result = formatThreadTitleContext([
      { role: "system", text: "System instructions" },
      { role: "user", text: `Fix Android pairing. ${"logs ".repeat(3_000)}Keep iOS behavior.` },
      { role: "assistant", text: "Found the cause." },
    ]);
    expect(result.message).toContain("USER:\nFix Android pairing.");
    expect(result.message).toContain("Keep iOS behavior.");
    expect(result.message).toContain("ASSISTANT:\nFound the cause.");
    expect(result.message).not.toContain("System instructions");
    expect(result.message.match(/USER:/g)).toHaveLength(1);
  });

  it("cuts both ends of a long message without splitting an emoji", () => {
    const result = limitTitleMessage(`${"a".repeat(9)}🚀${"b".repeat(20)}🚀${"c".repeat(9)}`, 41);
    expect(result).toBe(`${"a".repeat(9)}\n[Content truncated]\n${"c".repeat(9)}`);
  });
});
