import type { FolderRule, S3Rule, WebDavRule } from "../types";
import { s3Provider } from "./s3";
import type { RemoteProvider } from "./types";
import { webDavProvider } from "./webdav";

export {
  buildRuleAuthHeaders,
  encodeBasicAuth,
  getHeaderIgnoreCase,
  parseContentRange,
  requestWithRetry,
  RETRYABLE_HTTP_STATUSES,
  sendPutObject,
  setHeaderIgnoreCase,
  TransferCancelledError,
  type ContentRangeInfo,
  type RequestWithRetryOptions,
} from "./http";
export type {
  DirectoryListContext,
  ListContext,
  ObjectTransferContext,
  PreparedRequest,
  PrepareRequestInput,
  RemoteEntry,
  RemoteListResult,
  RemoteObjectStat,
  RemoteProvider,
  RequestUrlFn,
} from "./types";
export {
  extractRelativePathFromHref,
  getWebDavParentDirs,
  parsePropfindXml,
  WebDavProvider,
  webDavProvider,
  type PropfindEntry,
} from "./webdav";
export {
  asXmlArray,
  asXmlText,
  isXmlRecord,
  parseXmlDocument,
  parseXmlRoot,
  type ParsedXmlRoot,
  type ParseXmlOptions,
  type XmlRecord,
} from "./xml";
export {
  buildS3ListUrl,
  computePayloadSha256Hex,
  EMPTY_PAYLOAD_SHA256,
  extractRelativePathFromS3Key,
  parseListObjectsV2Xml,
  S3Provider,
  s3Provider,
  signS3Request,
  type ListObjectsV2Page,
  type S3ObjectEntry,
  type SignS3RequestOptions,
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
