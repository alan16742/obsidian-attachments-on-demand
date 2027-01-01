import { getLanguage } from "obsidian";
import { en, type TranslationKey } from "./en";
import { zhCN } from "./zh-cn";

type SupportedLocale = "en" | "zh-CN";
export type { TranslationKey };

type TranslationVars = Record<string, string | number>;

type ExtractPlaceholders<S extends string> =
  S extends `${string}{${infer Param}}${infer Rest}`
    ? Param | ExtractPlaceholders<Rest>
    : never;

type VarsForKey<K extends TranslationKey> = [
  ExtractPlaceholders<(typeof en)[K]>,
] extends [never]
  ? []
  : [vars: Record<ExtractPlaceholders<(typeof en)[K]>, string | number>];

const MESSAGES: Record<SupportedLocale, Record<TranslationKey, string>> = {
  en,
  "zh-CN": zhCN,
};

export function resolveLocale(lang?: string): SupportedLocale {
  const normalized = (lang ?? "").trim().toLowerCase();
  if (
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized.startsWith("zh-hans")
  ) {
    return "zh-CN";
  }
  return "en";
}

function getCurrentLocale(): SupportedLocale {
  const raw = typeof getLanguage === "function" ? getLanguage() : "en";
  return resolveLocale(raw);
}

function formatMessage(key: TranslationKey, vars?: TranslationVars): string {
  const locale = getCurrentLocale();
  const template = MESSAGES[locale][key] ?? en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name)
      ? String(vars[name])
      : match,
  );
}

export function t<K extends TranslationKey>(
  key: K,
  ...args: VarsForKey<K>
): string {
  return formatMessage(key, args[0]);
}

type PluralBaseKey = {
  [K in TranslationKey]: K extends `${infer Base}.one`
    ? `${Base}.other` extends TranslationKey
      ? Base
      : never
    : never;
}[TranslationKey];

type PluralExtraVars<B extends PluralBaseKey> = Omit<
  Record<
    ExtractPlaceholders<(typeof en)[`${B}.one`] | (typeof en)[`${B}.other`]>,
    string | number
  >,
  "count"
>;

export function tn<B extends PluralBaseKey>(
  baseKey: B,
  count: number,
  ...args: [keyof PluralExtraVars<B>] extends [never]
    ? []
    : [vars: PluralExtraVars<B>]
): string {
  const key = (
    count === 1 ? `${baseKey}.one` : `${baseKey}.other`
  ) as TranslationKey;
  return formatMessage(key, { count, ...(args[0] ?? {}) });
}
