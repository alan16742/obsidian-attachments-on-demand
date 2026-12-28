import type {
  FolderRule,
  RemoteProviderId,
  S3Rule,
  WebDavRule,
} from "../core/types";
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
export type {
  DeleteObjectsOptions,
  ObjectTransferContext,
  RemoteDeleteBatchResult,
  RemoteObjectStat,
  RemoteProvider,
  RequestUrlFn,
} from "./types";
export { computeMd5Base64, computeMd5Bytes } from "./shared/md5";
export {
  buildS3DeleteObjectsXml,
  computePayloadSha256Hex,
  EMPTY_PAYLOAD_SHA256,
  parseDeleteObjectsXml,
  signS3Request,
} from "./s3";

const PROVIDER_REGISTRY: Record<
  RemoteProviderId,
  RemoteProvider<FolderRule>
> = {
  webdav: webDavProvider as unknown as RemoteProvider<FolderRule>,
  s3: s3Provider as unknown as RemoteProvider<FolderRule>,
};

export function getProviderForRule(rule: WebDavRule): RemoteProvider<WebDavRule>;
export function getProviderForRule(rule: S3Rule): RemoteProvider<S3Rule>;
export function getProviderForRule(rule: FolderRule): RemoteProvider<FolderRule>;
export function getProviderForRule(rule: FolderRule): RemoteProvider<FolderRule> {
  return PROVIDER_REGISTRY[rule.provider];
}
