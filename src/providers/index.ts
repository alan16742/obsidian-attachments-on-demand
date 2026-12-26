import type { FolderRule, S3Rule, WebDavRule } from "../core/types";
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
} from "./http";
export type {
  DeleteObjectsOptions,
  ObjectTransferContext,
  RemoteDeleteBatchResult,
  RemoteObjectStat,
  RemoteProvider,
  RequestUrlFn,
} from "./types";
export { computeMd5Base64, computeMd5Bytes } from "./md5";
export {
  buildS3DeleteObjectsXml,
  computePayloadSha256Hex,
  EMPTY_PAYLOAD_SHA256,
  parseDeleteObjectsXml,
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
