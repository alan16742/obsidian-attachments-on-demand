import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, sanitizeSettings } from "../src/settings";

describe("settings sanitization", () => {
  it("sanitizes autoUpdateDelaySeconds and rule customHeaders bounds", () => {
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
          localFolder: "/_ignore/assets/",
          remoteBaseUrl: "https://example.com/dav/assets/",
          enabled: true,
          useBasicAuth: true,
          username: "u",
          password: "p",
          customHeaders: {
            " CF-Access-Client-Id ": "id-1",
            "": "drop-me",
            "CF-Access-Client-Secret": "sec-2",
          },
        },
      ],
    });
    expect(sanitized.rules[0].useBasicAuth).toBe(true);
    expect(sanitized.rules[0].customHeaders).toEqual({
      "CF-Access-Client-Id": "id-1",
      "CF-Access-Client-Secret": "sec-2",
    });
  });
});
