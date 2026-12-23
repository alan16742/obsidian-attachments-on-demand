import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, sanitizeSettings } from "../src/ui/settings";

describe("settings sanitization", () => {
  it("sanitizes autoUpdateDelaySeconds, WebDAV rules with SecretStorage IDs, customHeaders, and drops rules without valid provider", () => {
    expect(DEFAULT_SETTINGS.autoUpdateDelaySeconds).toBe(10);
    expect(sanitizeSettings(null).autoUpdateDelaySeconds).toBe(10);
    expect(
      sanitizeSettings({ autoUpdateDelaySeconds: 0 }).autoUpdateDelaySeconds,
    ).toBe(0);
    expect(
      sanitizeSettings({ autoUpdateDelaySeconds: -5 }).autoUpdateDelaySeconds,
    ).toBe(0);
    expect(
      sanitizeSettings({ autoUpdateDelaySeconds: 9999 }).autoUpdateDelaySeconds,
    ).toBe(3600);

    const sanitized = sanitizeSettings({
      rules: [
        {
          id: "r1",
          provider: "webdav",
          localFolder: "/_ignore/assets/",
          remoteBaseUrl: "https://example.com/dav/assets/",
          enabled: true,
          useBasicAuth: true,
          username: "u",
          passwordSecretId: " webdav-pass ",
          customHeaders: {
            " CF-Access-Client-Id ": "id-1",
            "": "drop-me",
            "CF-Access-Client-Secret": "sec-2",
          },
        },
        {
          id: "invalid-no-provider",
          localFolder: "_ignore/legacy",
          remoteBaseUrl: "https://example.com/legacy",
        },
      ],
    });

    expect(sanitized.maxUploadSizeMB).toBe(100);
    expect(sanitized.allowUpload).toBe(false);
    expect(sanitizeSettings({ allowUpload: true }).allowUpload).toBe(true);
    expect(sanitized.overwriteExisting).toBe(false);
    expect(sanitizeSettings({ overwriteExisting: true }).overwriteExisting).toBe(
      true,
    );
    expect(sanitizeSettings({ maxUploadSizeMB: 0 }).maxUploadSizeMB).toBe(1);
    expect(sanitizeSettings({ maxUploadSizeMB: 9999 }).maxUploadSizeMB).toBe(
      512,
    );

    expect(sanitized.rules).toHaveLength(1);
    const rule = sanitized.rules[0];
    expect(rule.provider).toBe("webdav");
    if (rule.provider === "webdav") {
      expect(rule.localFolder).toBe("_ignore/assets");
      expect(rule.remoteBaseUrl).toBe("https://example.com/dav/assets");
      expect(rule.useBasicAuth).toBe(true);
      expect(rule.username).toBe("u");
      expect(rule.passwordSecretId).toBe("webdav-pass");
    }
    expect(rule.customHeaders).toEqual({
      "CF-Access-Client-Id": "id-1",
      "CF-Access-Client-Secret": "sec-2",
    });
  });

  it("sanitizes S3 rules with SecretStorage IDs and normalized endpoint, bucket, prefix, and pathStyle defaults", () => {
    const sanitized = sanitizeSettings({
      rules: [
        {
          id: "s3-1",
          provider: "s3",
          localFolder: "/_ignore/s3-media/",
          enabled: true,
          endpoint: "https://s3.us-east-1.amazonaws.com/",
          region: " us-east-1 ",
          bucket: "/my-bucket/",
          prefix: "/vault/media/",
          accessKeyId: " AKIA123 ",
          secretAccessKeySecretId: " s3-secret-key ",
          sessionTokenSecretId: " s3-session-tok ",
          pathStyle: false,
          customHeaders: { "X-Custom": "1" },
        },
        {
          id: "s3-defaults",
          provider: "s3",
          localFolder: "_ignore/minio",
          endpoint: "http://127.0.0.1:9000",
          bucket: "bkt",
          accessKeyId: "minio",
          secretAccessKeySecretId: "minio-secret",
        },
      ],
    });

    expect(sanitized.rules).toHaveLength(2);
    expect(sanitized.rules[0]).toEqual({
      id: "s3-1",
      provider: "s3",
      localFolder: "_ignore/s3-media",
      enabled: true,
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1",
      bucket: "my-bucket",
      prefix: "vault/media",
      accessKeyId: "AKIA123",
      secretAccessKeySecretId: "s3-secret-key",
      sessionTokenSecretId: "s3-session-tok",
      pathStyle: false,
      customHeaders: { "X-Custom": "1" },
    });

    expect(sanitized.rules[1]).toEqual({
      id: "s3-defaults",
      provider: "s3",
      localFolder: "_ignore/minio",
      enabled: true,
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      bucket: "bkt",
      prefix: "",
      accessKeyId: "minio",
      secretAccessKeySecretId: "minio-secret",
      sessionTokenSecretId: "",
      pathStyle: true,
      customHeaders: {},
    });
  });

  it("assigns unique IDs when rule IDs are missing or duplicated", () => {
    const sanitized = sanitizeSettings({
      rules: [
        {
          id: "dup",
          provider: "webdav",
          localFolder: "_ignore/a",
          remoteBaseUrl: "https://example.com/a",
        },
        {
          id: "dup",
          provider: "webdav",
          localFolder: "_ignore/b",
          remoteBaseUrl: "https://example.com/b",
        },
        {
          provider: "webdav",
          localFolder: "_ignore/c",
          remoteBaseUrl: "https://example.com/c",
        },
      ],
    });

    expect(sanitized.rules).toHaveLength(3);
    expect(sanitized.rules[0].id).toBe("dup");
    expect(sanitized.rules[1].id).not.toBe("dup");
    expect(sanitized.rules[2].id).toBeTruthy();
    expect(new Set(sanitized.rules.map((r) => r.id)).size).toBe(3);
  });
});
