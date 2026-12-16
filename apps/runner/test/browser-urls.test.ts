import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../src/browser/urls";

/**
 * Issue #144: the runner's Chromium runs as the user with no folder restriction, and the
 * agent browser tools skip the risk classifier. Navigation must therefore not reach local
 * files (or any other non-web scheme): `browser_navigate` to `file:///...` would read any
 * file on the machine, CodeDen's install token included.
 */
describe("normalizeUrl", () => {
  it("keeps http(s) URLs and bare hosts", () => {
    expect(normalizeUrl("example.com")).toBe("http://example.com/");
    expect(normalizeUrl("https://example.com/docs?q=1")).toBe("https://example.com/docs?q=1");
  });

  it("refuses file URLs, which would read any file on the runner", () => {
    expect(() => normalizeUrl("file:///C:/Users/me/.codeden/token")).toThrow(/not allowed/);
    expect(() => normalizeUrl("file://localhost/etc/passwd")).toThrow(/not allowed/);
  });

  it("refuses other non-web schemes", () => {
    for (const url of ["data:text/html,<h1>hi</h1>", "about:blank", "javascript:alert(1)"]) {
      expect(() => normalizeUrl(url)).toThrow(/not allowed/);
    }
  });
});
