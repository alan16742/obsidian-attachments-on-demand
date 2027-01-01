import type { SettingDefinitionGroup } from "obsidian";
import { describe, expect, it } from "vitest";
import { createMapSecretResolver } from "../src/core/secrets";
import {
  DEFAULT_SETTINGS,
  getDirectLinkCategory,
  getRuleConfigWarning,
  sanitizeSettings,
} from "../src/core/settings";
import { AttachmentsOnDemandSettingTab } from "../src/ui/settings";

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
    expect(
      sanitizeSettings({ showErrorNotices: undefined }).showErrorNotices,
    ).toBe(true);
    expect(
      sanitizeSettings({
        chunkSizeMB: null as never,
        failureCooldownSeconds: "" as never,
        maxUploadSizeMB: false as never,
      }),
    ).toMatchObject({
      chunkSizeMB: DEFAULT_SETTINGS.chunkSizeMB,
      failureCooldownSeconds: DEFAULT_SETTINGS.failureCooldownSeconds,
      maxUploadSizeMB: DEFAULT_SETTINGS.maxUploadSizeMB,
    });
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

  it("preserves ./ subfolder patterns, validates invalid patterns, and detects shadowed rules", () => {
    const sanitized = sanitizeSettings({
      rules: [
        {
          id: "r-sub",
          provider: "webdav",
          localFolder: ".\\assets\\",
          remoteBaseUrl: "https://subfolder.example.com/vault",
        },
        {
          id: "r-fixed",
          provider: "webdav",
          localFolder: "_ignore/assets",
          remoteBaseUrl: "https://folder.example.com/assets",
        },
        {
          id: "r-wild",
          provider: "webdav",
          localFolder: "././*.assets/",
          remoteBaseUrl: "https://typora.example.com/vault",
        },
        {
          id: "r-bad-dot",
          provider: "webdav",
          localFolder: "./",
          remoteBaseUrl: "https://bad.example.com/vault",
        },
        {
          id: "r-bad-star",
          provider: "webdav",
          localFolder: "./*",
          remoteBaseUrl: "https://bad2.example.com/vault",
        },
      ],
    });

    expect(sanitized.rules.map((r) => r.localFolder)).toEqual([
      "./assets",
      "_ignore/assets",
      "./*.assets",
      "",
      "./*",
    ]);

    const secrets = createMapSecretResolver({});
    // r-sub (./assets) is valid and not shadowed
    expect(
      getRuleConfigWarning(sanitized.rules[0], secrets, sanitized.rules),
    ).toBeNull();
    // r-fixed (_ignore/assets) below ./assets IS shadowed
    expect(
      getRuleConfigWarning(sanitized.rules[1], secrets, sanitized.rules),
    ).toContain("./assets");
    // Swapping r-fixed above r-sub clears the shadowing warning
    const reordered = [
      sanitized.rules[1],
      sanitized.rules[0],
      sanitized.rules[2],
    ];
    expect(getRuleConfigWarning(reordered[0], secrets, reordered)).toBeNull();
    expect(getRuleConfigWarning(reordered[1], secrets, reordered)).toBeNull();
    // Invalid ./ and ./* report incomplete warning
    expect(
      getRuleConfigWarning(sanitized.rules[3], secrets, sanitized.rules),
    ).toBeTruthy();
    expect(
      getRuleConfigWarning(sanitized.rules[4], secrets, sanitized.rules),
    ).toBeTruthy();
  });

  it("renders rule groups collapsed by default in Settings tab", () => {
    const plugin = {
      settings: sanitizeSettings({
        rules: [
          {
            id: "r1",
            provider: "openlist",
            localFolder: "assets",
            baseUrl: "https://openlist.example.com",
            remotePath: "/assets",
            tokenSecretId: "tok",
          },
          {
            id: "r2",
            provider: "webdav",
            localFolder: "./assets",
            remoteBaseUrl: "https://sub.example.com/vault",
          },
        ],
      }),
      secrets: createMapSecretResolver({ tok: "abc" }),
      uploader: {
        countPendingForRule: () => 0,
        isPathPending: () => false,
      },
      hydrator: {
        getManagedEntries: () => new Map(),
      },
    };
    const app = { vault: { getFiles: () => [] } };
    const tab = new AttachmentsOnDemandSettingTab(
      app as never,
      plugin as never,
    );

    const defs = tab.getSettingDefinitions();
    const ruleGroups = defs.filter(
      (d): d is SettingDefinitionGroup =>
        "type" in d && d.type === "group" && Boolean(d.id?.startsWith("rule-")),
    );
    expect(ruleGroups).toHaveLength(2);
    // Collapsed by default: only header item is present
    expect(ruleGroups[0].cls).toContain("is-collapsed");
    expect(ruleGroups[0].items?.map((i) => i.id)).toEqual(["r1-header"]);
    expect(ruleGroups[1].cls).toContain("is-collapsed");
    expect(ruleGroups[1].items?.map((i) => i.id)).toEqual(["r2-header"]);
  });

  it("defaults directLinkCategories to empty, sanitizes valid categories in canonical order, and classifies extensions", () => {
    expect(DEFAULT_SETTINGS.directLinkCategories).toEqual([]);
    expect(sanitizeSettings(null).directLinkCategories).toEqual([]);
    expect(
      sanitizeSettings({
        directLinkCategories: [
          "pdf",
          "video",
          "unknown" as never,
          "video",
          "image",
        ],
      }).directLinkCategories,
    ).toEqual(["image", "video", "pdf"]);

    expect(getDirectLinkCategory("a/pic.PNG")).toBe("image");
    expect(getDirectLinkCategory("a/song.m4a")).toBe("audio");
    expect(getDirectLinkCategory("a/clip.mp4")).toBe("video");
    expect(getDirectLinkCategory("a/doc.pdf")).toBe("pdf");
    expect(getDirectLinkCategory("a/notes.md")).toBeNull();
  });
});
