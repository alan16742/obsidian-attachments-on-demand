import { describe, expect, it } from "vitest";
import { validateDownloadPayload } from "../src/download";
import {
  buildRuleAuthHeaders,
  parseContentRange,
  redactRuleSecrets,
  resolveRemoteTarget,
} from "../src/providers";
import { resolveS3Credentials } from "../src/providers/s3";
import {
  encodePathSegments,
  isExtensionAllowed,
} from "../src/core/rules";
import { createMapSecretResolver } from "../src/core/secrets";
import type { S3Rule, WebDavRule } from "../src/core/types";

const sampleSecrets = createMapSecretResolver({
  "webdav-pass": "secret",
  "cf-pass": "pw",
  "s3-secret": "SUPER_SECRET_KEY",
  "s3-session": "TEMP_SESSION_TOK",
});

const sampleRules: WebDavRule[] = [
  {
    id: "r1",
    provider: "webdav",
    localFolder: "_ignore/assets",
    remoteBaseUrl: "https://example.com/dav/assets/",
    enabled: true,
    useBasicAuth: true,
    username: "test",
    passwordSecretId: "webdav-pass",
    customHeaders: {},
  },
  {
    id: "r2",
    provider: "webdav",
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
    provider: "webdav",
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

  it("builds auth headers from SecretStorage password, customHeaders, and case-insensitive override", () => {
    expect(buildRuleAuthHeaders(sampleRules[0], sampleSecrets)).toEqual({
      Authorization: `Basic ${Buffer.from("test:secret").toString("base64")}`,
    });
    expect(buildRuleAuthHeaders(sampleRules[1], sampleSecrets)).toEqual({
      "X-Token": "tok123",
    });
    expect(buildRuleAuthHeaders(sampleRules[2], sampleSecrets)).toEqual({});

    // Combined Basic Auth + multiple Cloudflare Access custom headers
    const cfRule: WebDavRule = {
      id: "cf",
      provider: "webdav",
      localFolder: "_ignore/cf",
      remoteBaseUrl: "https://example.com/dav/cf",
      enabled: true,
      useBasicAuth: true,
      username: "alice",
      passwordSecretId: "cf-pass",
      customHeaders: {
        "CF-Access-Client-Id": "client-id-123",
        "CF-Access-Client-Secret": "client-secret-456",
        "   ": "ignored",
        "X-Empty": "",
      },
    };
    expect(buildRuleAuthHeaders(cfRule, sampleSecrets)).toEqual({
      Authorization: `Basic ${Buffer.from("alice:pw").toString("base64")}`,
      "CF-Access-Client-Id": "client-id-123",
      "CF-Access-Client-Secret": "client-secret-456",
    });

    // Explicit custom Authorization overrides Basic Auth case-insensitively without duplicates
    const overrideRule: WebDavRule = {
      ...cfRule,
      customHeaders: {
        authorization: "Bearer custom-token",
        "CF-Access-Client-Id": "client-id-123",
      },
    };
    expect(buildRuleAuthHeaders(overrideRule, sampleSecrets)).toEqual({
      authorization: "Bearer custom-token",
      "CF-Access-Client-Id": "client-id-123",
    });

    // Missing secret ID throws a clear error
    expect(() =>
      buildRuleAuthHeaders(
        { ...cfRule, passwordSecretId: "missing-secret" },
        sampleSecrets,
      ),
    ).toThrow(/missing-secret/);

    // Basic Auth enabled with neither username nor password secret throws instead of silently going anonymous
    expect(() =>
      buildRuleAuthHeaders(
        { ...cfRule, username: "", passwordSecretId: "" },
        sampleSecrets,
      ),
    ).toThrow(/Basic Auth/);

    // Username-only Basic Auth (e.g. token-only auth) still works
    expect(
      buildRuleAuthHeaders(
        { ...cfRule, username: "token-only", passwordSecretId: "" },
        sampleSecrets,
      ),
    ).toMatchObject({
      Authorization: `Basic ${Buffer.from("token-only:").toString("base64")}`,
    });
  });

  it("resolves S3 rules (path-style & virtual-host style), validates SecretStorage presence, and redacts resolved secrets", () => {
    const s3PathRule: S3Rule = {
      id: "s3-path",
      provider: "s3",
      localFolder: "_ignore/s3",
      enabled: true,
      endpoint: "http://127.0.0.1:9000/",
      region: "us-east-1",
      bucket: "media",
      prefix: "/vault/assets/",
      accessKeyId: "AKIA_TEST_KEY",
      secretAccessKeySecretId: "s3-secret",
      sessionTokenSecretId: "s3-session",
      pathStyle: true,
      customHeaders: {},
    };
    const s3VhostRule: S3Rule = {
      ...s3PathRule,
      id: "s3-vhost",
      localFolder: "_ignore/s3/sub",
      endpoint: "https://s3.us-west-2.amazonaws.com",
      region: "us-west-2",
      bucket: "my-bucket",
      prefix: "",
      pathStyle: false,
    };

    expect(resolveS3Credentials(s3PathRule, sampleSecrets)).toEqual({
      accessKeyId: "AKIA_TEST_KEY",
      secretAccessKey: "SUPER_SECRET_KEY",
      sessionToken: "TEMP_SESSION_TOK",
    });
    expect(() =>
      resolveS3Credentials(
        { ...s3PathRule, secretAccessKeySecretId: "" },
        sampleSecrets,
      ),
    ).toThrow(/Access Key/);
    expect(() =>
      resolveS3Credentials(s3PathRule, createMapSecretResolver({})),
    ).toThrow(/s3-secret/);

    const t1 = resolveRemoteTarget(
      "_ignore/s3/pics/photo (1) + 12月.jpg",
      [s3PathRule, s3VhostRule],
    );
    expect(t1?.rule.id).toBe("s3-path");
    expect(t1?.remoteUrl).toBe(
      "http://127.0.0.1:9000/media/vault/assets/pics/photo%20%281%29%20%2B%2012%E6%9C%88.jpg",
    );

    const t2 = resolveRemoteTarget(
      "_ignore/s3/sub/doc.pdf",
      [s3PathRule, s3VhostRule],
    );
    expect(t2?.rule.id).toBe("s3-vhost");
    expect(t2?.remoteUrl).toBe(
      "https://my-bucket.s3.us-west-2.amazonaws.com/doc.pdf",
    );

    const redacted = redactRuleSecrets(
      "auth failed for AKIA_TEST_KEY / SUPER_SECRET_KEY / TEMP_SESSION_TOK",
      s3PathRule,
      sampleSecrets,
    );
    expect(redacted).not.toContain("AKIA_TEST_KEY");
    expect(redacted).not.toContain("SUPER_SECRET_KEY");
    expect(redacted).not.toContain("TEMP_SESSION_TOK");

    expect(() =>
      resolveS3Credentials(
        { ...s3PathRule, sessionTokenSecretId: "missing-session" },
        sampleSecrets,
      ),
    ).toThrow(/missing-session/);
    expect(
      resolveS3Credentials(
        { ...s3PathRule, sessionTokenSecretId: "" },
        sampleSecrets,
      ).sessionToken,
    ).toBeUndefined();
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
