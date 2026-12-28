import { findLongestMatchingRule } from "../core/rules";
import type {
  FolderRule,
  RemoteProviderId,
  ResolvedRemoteTarget,
} from "../core/types";
import { openListProvider } from "./openlist";
import { s3Provider } from "./s3";
import type { RemoteProvider } from "./types";
import { webDavProvider } from "./webdav";

export {
  buildRuleAuthHeaders,
  getHeaderIgnoreCase,
  parseContentRange,
  requestWithRetry,
  toPutObjectResult,
  TransferCancelledError,
} from "./shared/http";
export {
  collectRuleSecretValues,
  getProviderDescriptor,
  hasMissingRuleSecrets,
  isRuleSecretMissing,
  isSupportedProviderId,
  PROVIDER_DESCRIPTORS,
  redactRuleSecrets,
  resolveRequiredRuleSecret,
  resolveRuleSecret,
} from "./descriptors";
export type {
  DeleteObjectsOptions,
  ObjectTransferContext,
  RemoteDeleteBatchResult,
  RemoteObjectStat,
  RemoteProvider,
  RequestUrlFn,
} from "./types";

const PROVIDER_REGISTRY: Record<
  RemoteProviderId,
  RemoteProvider<FolderRule>
> = {
  webdav: webDavProvider as unknown as RemoteProvider<FolderRule>,
  s3: s3Provider as unknown as RemoteProvider<FolderRule>,
  openlist: openListProvider as unknown as RemoteProvider<FolderRule>,
};

export function getProviderForRule<R extends FolderRule>(
  rule: R,
): RemoteProvider<R> {
  return PROVIDER_REGISTRY[rule.provider] as unknown as RemoteProvider<R>;
}

export function buildRemoteUrlForRule(
  rule: FolderRule,
  relativePath: string,
): string {
  return getProviderForRule(rule).buildObjectUrl(rule, relativePath);
}

/**
 * Matches a vault-relative file path against enabled FolderRules using
 * longest localFolder prefix match, and derives its deterministic remote URL.
 */
export function resolveRemoteTarget(
  filePath: string,
  rules: FolderRule[],
): ResolvedRemoteTarget | null {
  const matched = findLongestMatchingRule(filePath, rules);
  if (!matched) return null;

  const remoteUrl = buildRemoteUrlForRule(matched.rule, matched.relativePath);
  if (!remoteUrl) return null;

  return {
    rule: matched.rule,
    relativePath: matched.relativePath,
    remoteUrl,
  };
}
