import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { en, type TranslationKey } from "../src/i18n/en";
import { resolveLocale, t } from "../src/i18n";
import { zhCN } from "../src/i18n/zh-cn";

const SRC_DIR = resolve(process.cwd(), "src");
const I18N_DIR = resolve(SRC_DIR, "i18n");

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (fullPath === I18N_DIR) continue;
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractPlaceholders(template: string): string[] {
  const matches = template.matchAll(/\{(\w+)\}/g);
  return Array.from(new Set(Array.from(matches, (m) => m[1]))).sort();
}

describe("i18n", () => {
  it("resolves Simplified Chinese locales to zh-CN and others to en", () => {
    expect(resolveLocale("zh")).toBe("zh-CN");
    expect(resolveLocale("zh-CN")).toBe("zh-CN");
    expect(resolveLocale("zh-Hans")).toBe("zh-CN");
    expect(resolveLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(resolveLocale("zh-TW")).toBe("en");
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("")).toBe("en");
    expect(resolveLocale(undefined)).toBe("en");
  });

  it("interpolates placeholders via t()", () => {
    expect(t("common.cancel")).toBe("Cancel");
    expect(t("action.dehydrate.done.other", { count: 3, bytes: "12 KB" })).toBe(
      "Attachments On-Demand: dehydrated 3 files, reclaimed 12 KB.",
    );
  });

  it("has identical keys in the exact same order in en and zhCN", () => {
    const enKeys = Object.keys(en);
    const zhKeys = Object.keys(zhCN);
    expect(zhKeys).toEqual(enKeys);
  });

  it("has matching placeholders for every key across en and zhCN", () => {
    const mismatches: string[] = [];
    for (const key of Object.keys(en) as TranslationKey[]) {
      const enVars = extractPlaceholders(en[key]);
      const zhVars = extractPlaceholders(zhCN[key]);
      if (enVars.join(",") !== zhVars.join(",")) {
        mismatches.push(
          `${key}: en={${enVars.join(", ")}} vs zh-CN={${zhVars.join(", ")}}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("has no unused translation keys in src/", () => {
    const source = collectTsFiles(SRC_DIR)
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");

    const unused = (Object.keys(en) as TranslationKey[]).filter((key) => {
      const candidates: string[] = [key];
      if (key.endsWith(".one") || key.endsWith(".other")) {
        candidates.push(key.replace(/\.(one|other)$/, ""));
      }
      return !candidates.some((candidate) => {
        const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(["'\`])${escaped}\\1`).test(source);
      });
    });

    expect(unused).toEqual([]);
  });
});
