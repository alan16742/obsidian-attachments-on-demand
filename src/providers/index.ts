import type { FolderRule, S3Rule, WebDavRule } from "../core/types";
import { s3Provider } from "./s3";
import type { RemoteProvider } from "./types";
import { webDavProvider } from "./webdav";

export {
  buildRuleAuthHeaders,
  getHeaderIgnoreCase,
  parseContentRange,
  requestWithRetry,
  TransferCancelledError,
} from "./http";
export type {
  ObjectTransferContext,
  RemoteObjectStat,
  RemoteProvider,
  RequestUrlFn,
} from "./types";
export {
  computePayloadSha256Hex,
  EMPTY_PAYLOAD_SHA256,
  signS3Request,
} from "./s3";

export function getProviderForRule(rule: WebDavRule): RemoteProvider<WebDavRule>;
export function getProviderForRule(rule: S3Rule): RemoteProvider<S3Rule>;
export function getProviderForRule(rule: FolderRule): RemoteProvider<FolderRule>;
export function getProviderForRule(rule: FolderRule): RemoteProvider<FolderRule> {
  if (rule.provider === "s3") {
    return s3Provider as unknown as RemoteProvider<FolderRule>;
  }
  return webDavProvider as unknown as RemoteProvider<FolderRule>;
}
