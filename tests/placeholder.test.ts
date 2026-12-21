import { describe, expect, it } from "vitest";
import {
  buildRuleAuthHeaders,
  encodePathSegments,
  isExtensionAllowed,
  parseContentRange,
  resolveRemoteTarget,
  validateDownloadPayload,
} from "../src/placeholder";
import type { FolderRule } from "../src/types";

const sampleRules: FolderRule[] = [
  {
    id: "r1",
    localFolder: "_ignore/assets",
    remoteBaseUrl: "https://example.com/dav/assets/",
    enabled: true,
    useBasicAuth: true,
    username: "test",
    password: "secret",
    customHeaders: {},
  },
  {
    id: "r2",
    localFolder: "_ignore/assets/special",
    remoteBaseUrl: "https://cdn.example.com/special",
    enabled: true,
    useBasicAuth: false,
    customHeaders: {
      "X-Token": "tok123",
    },
  },
  {
    id: "r3",
    localFolder: "_ignore/disabled",
    remoteBaseUrl: "https://disabled.example.com",
    enabled: false,
    useBasicAuth: false,
    customHeaders: {},
  },
];

describe("folder rule mapping & validation", () => {
  it("resolves longest-prefix folder rule and encodes Unicode/space path segments", () => {
    const t1 = resolveRemoteTarget(
      "_ignore/assets/recordings/12月15日 14点17分.m4a",
      sampleRules,
    );
    expect(t1).not.toBeNull();
    expect(t1?.rule.id).toBe("r1");
    expect(t1?.relativePath).toBe("recordings/12月15日 14点17分.m4a");
    expect(t1?.remoteUrl).toBe(
      "https://example.com/dav/assets/recordings/12%E6%9C%8815%E6%97%A5%2014%E7%82%B917%E5%88%86.m4a",
    );

    // Nested longer prefix wins over parent folder
    const t2 = resolveRemoteTarget(
      "_ignore/assets/special/demo.jpg",
      sampleRules,
    );
    expect(t2?.rule.id).toBe("r2");
    expect(t2?.remoteUrl).toBe("https://cdn.example.com/special/demo.jpg");

    // Prefix boundary protection: _ignore/assets_other must NOT match _ignore/assets
    expect(
      resolveRemoteTarget("_ignore/assets_other/a.jpg", sampleRules),
    ).toBeNull();

    // Disabled rule is skipped
    expect(
      resolveRemoteTarget("_ignore/disabled/a.jpg", sampleRules),
    ).toBeNull();
  });

  it("encodes special path characters segment by segment", () => {
    expect(encodePathSegments("a/b #1/c%20d.jpg")).toBe(
      "a/b%20%231/c%2520d.jpg",
    );
  });

  it("checks extension whitelist case-insensitively", () => {
    expect(isExtensionAllowed("_ignore/assets/IMG.JPG", ["jpg", "png"])).toBe(
      true,
    );
    expect(isExtensionAllowed("_ignore/assets/note.md", ["jpg", "png"])).toBe(
      false,
    );
    expect(isExtensionAllowed("_ignore/assets/noext", ["jpg"])).toBe(false);
  });

  it("builds auth headers supporting Basic Auth, multiple custom headers, combined mode, and case-insensitive override", () => {
    expect(buildRuleAuthHeaders(sampleRules[0])).toEqual({
      Authorization: `Basic ${Buffer.from("test:secret").toString("base64")}`,
    });
    expect(buildRuleAuthHeaders(sampleRules[1])).toEqual({
      "X-Token": "tok123",
    });
    expect(buildRuleAuthHeaders(sampleRules[2])).toEqual({});

    // Combined Basic Auth + multiple Cloudflare Access headers
    const cfRule: FolderRule = {
      id: "cf",
      localFolder: "_ignore/cf",
      remoteBaseUrl: "https://example.com/dav/cf",
      enabled: true,
      useBasicAuth: true,
      username: "alice",
      password: "pw",
      customHeaders: {
        "CF-Access-Client-Id": "client-id-123",
        "CF-Access-Client-Secret": "client-secret-456",
        "   ": "ignored",
        "X-Empty": "",
      },
    };
    expect(buildRuleAuthHeaders(cfRule)).toEqual({
      Authorization: `Basic ${Buffer.from("alice:pw").toString("base64")}`,
      "CF-Access-Client-Id": "client-id-123",
      "CF-Access-Client-Secret": "client-secret-456",
    });

    // Explicit custom Authorization overrides Basic Auth case-insensitively without duplicates
    const overrideRule: FolderRule = {
      ...cfRule,
      customHeaders: {
        authorization: "Bearer custom-token",
        "CF-Access-Client-Id": "client-id-123",
      },
    };
    expect(buildRuleAuthHeaders(overrideRule)).toEqual({
      authorization: "Bearer custom-token",
      "CF-Access-Client-Id": "client-id-123",
    });
  });

  it("parses Content-Range headers strictly", () => {
    expect(parseContentRange("bytes 0-1023/504983")).toEqual({
      start: 0,
      end: 1023,
      total: 504983,
    });
    expect(parseContentRange("bytes */504983")).toBeNull();
    expect(parseContentRange("bytes 500-400/504983")).toBeNull();
  });

  it("rejects HTML error pages and empty bodies for binary files", () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
      .buffer;
    expect(
      validateDownloadPayload(
        206,
        { "content-type": "image/jpeg" },
        jpegBytes,
        "_ignore/assets/a.jpg",
      ).ok,
    ).toBe(true);

    expect(
      validateDownloadPayload(
        200,
        { "content-type": "image/jpeg" },
        new ArrayBuffer(0),
        "_ignore/assets/a.jpg",
      ).ok,
    ).toBe(false);

    const htmlBuf = new TextEncoder().encode(
      "<!DOCTYPE html><html><body>Login</body></html>",
    ).buffer;
    expect(
      validateDownloadPayload(
        200,
        { "content-type": "text/html; charset=utf-8" },
        htmlBuf,
        "_ignore/assets/a.jpg",
      ).ok,
    ).toBe(false);
    expect(
      validateDownloadPayload(
        200,
        { "content-type": "application/octet-stream" },
        htmlBuf,
        "_ignore/assets/a.jpg",
      ).ok,
    ).toBe(false);
    expect(
      validateDownloadPayload(
        200,
        { "content-type": "text/html" },
        htmlBuf,
        "_ignore/assets/page.html",
      ).ok,
    ).toBe(true);
  });
});
