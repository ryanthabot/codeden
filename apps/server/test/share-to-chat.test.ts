import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "../src/mcp/registry";
import { shareToChat } from "../src/mcp/tools/share-to-chat";
import { MAX_ATTACHMENT_BYTES } from "../src/services/artifacts";
import type { AppServices } from "../src/services/container";

/** The most characters 20 MB of bytes can take as base64: 4 characters per 3 bytes. */
const MAX_BASE64_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

const caller = {
  role: "agent" as const,
  sessionId: "s1",
  projectId: null,
  caller: "mcp" as const,
  signal: new AbortController().signal,
};

/** The registry over the services share_to_chat's base64 branch reads before it refuses. */
function registry() {
  const services = {
    sessionRepo: { get: () => ({ id: "s1", projectId: null, cwd: process.cwd() }) },
    paths: { home: process.cwd() },
  } as unknown as AppServices;
  return new ToolRegistry([shareToChat], services);
}

afterEach(() => {
  vi.restoreAllMocks();
});

// #146: imageBase64 had no maximum, and the handler decoded it before checking its size, so
// one call could carry, keep and decode an arbitrarily large string.
describe("share_to_chat imageBase64", () => {
  it("caps imageBase64 at what 20 MB of bytes can encode", () => {
    const oversized = "A".repeat(MAX_BASE64_CHARS + 4);
    expect(shareToChat.input.safeParse({ imageBase64: oversized }).success).toBe(false);
    expect(shareToChat.input.safeParse({ imageBase64: "aGk=" }).success).toBe(true);
  });

  it("refuses an oversized imageBase64 without decoding it", async () => {
    const oversized = "A".repeat(MAX_BASE64_CHARS + 4);
    const from = vi.spyOn(Buffer, "from");
    const result = await registry().call("share_to_chat", { imageBase64: oversized }, caller);
    expect(result.isError).toBe(true);
    // The handler decodes with Buffer.from(imageBase64, "base64"): a call with the oversized
    // string as its first argument is the decode this must avoid.
    expect(from.mock.calls.some(([value]) => value === oversized)).toBe(false);
  });
});
