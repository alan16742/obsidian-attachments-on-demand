import { buildRemoteVersion } from "../../core/rules";
import type { SecretResolver } from "../../core/secrets";
import type { OpenListRule } from "../../core/types";
import {
  formatProviderError,
  providerRequest,
  TransferCancelledError,
} from "../shared/http";
import { runMultipartUpload } from "../shared/operations";
import type {
  MultipartUploadConfig,
  ObjectTransferContext,
  PutObjectResult,
  RemoteProvider,
} from "../types";

const OPENLIST_MULTIPART_MIN_CHUNK_BYTES = 1024 * 1024;
const OPENLIST_COMPLETE_POLL_INTERVAL_MS = 500;
const OPENLIST_COMPLETE_MAX_POLLS = 20;

export interface OpenListEnvelope<T = unknown> {
  code: number;
  message: string;
  data: T;
}

interface OpenListMultipartSession {
  upload_id?: string;
  state?: string;
  chunk_size?: number;
  total_chunks?: number;
  error?: string;
}

function isOpenListMultipartUnsupported(
  httpStatus: number,
  code?: number,
  message?: string,
): boolean {
  if (httpStatus === 404 || httpStatus === 405 || httpStatus === 501) {
    return true;
  }
  if (code === 404 || code === 405 || code === 501) {
    return true;
  }
  const lower = (message ?? "").toLowerCase();
  return (
    lower.includes("multipart") &&
    (lower.includes("disabled") ||
      lower.includes("not enabled") ||
      lower.includes("not supported") ||
      lower.includes("not found"))
  );
}

export interface OpenListMultipartDeps {
  provider: RemoteProvider<OpenListRule>;
  buildApiUrl: (rule: OpenListRule, apiPath: string) => string;
  encodeFilePathHeader: (fullPath: string) => string;
  parseEnvelope: <T>(
    status: number,
    text: string,
    rule: OpenListRule,
    secrets: SecretResolver | undefined,
    label: string,
  ) => OpenListEnvelope<T>;
}

/**
 * Attempts OpenList native multipart upload (`/api/fs/multipart/*`).
 * Returns null only when the server explicitly does not support or disables multipart upload
 * so the caller can fall back cleanly to `PUT /api/fs/put`.
 */
export async function tryOpenListMultipartUpload(
  deps: OpenListMultipartDeps,
  rule: OpenListRule,
  fullPath: string,
  relativePath: string,
  body: ArrayBuffer,
  multipart: MultipartUploadConfig,
  ctx: ObjectTransferContext,
): Promise<PutObjectResult | null> {
  const { provider, buildApiUrl, encodeFilePathHeader, parseEnvelope } = deps;
  const requestedChunkSize = Math.max(
    OPENLIST_MULTIPART_MIN_CHUNK_BYTES,
    Math.floor(multipart.chunkSizeBytes),
  );
  const initUrl = buildApiUrl(rule, "/api/fs/multipart/init");
  const initRes = await providerRequest(provider, rule, ctx, {
    url: initUrl,
    method: "POST",
    headers: {
      "File-Path": encodeFilePathHeader(fullPath),
      "X-File-Size": String(body.byteLength),
      "X-Chunk-Size": String(requestedChunkSize),
      Overwrite: "true",
    },
    label: `OpenList multipart/init ${relativePath}`,
  });

  if (isOpenListMultipartUnsupported(initRes.status)) {
    ctx.log?.(
      `OpenList multipart upload returned HTTP ${initRes.status}; falling back to PUT /api/fs/put`,
    );
    return null;
  }

  const initEnv = parseEnvelope<OpenListMultipartSession | null>(
    initRes.status,
    initRes.text,
    rule,
    ctx.secrets,
    `OpenList multipart/init ${relativePath}`,
  );
  if (initEnv.code !== 200) {
    if (
      isOpenListMultipartUnsupported(
        initRes.status,
        initEnv.code,
        initEnv.message,
      )
    ) {
      ctx.log?.(
        `OpenList multipart upload unavailable (${initEnv.code}: ${initEnv.message}); falling back to PUT /api/fs/put`,
      );
      return null;
    }
    throw formatProviderError(
      `OpenList multipart/init ${relativePath} failed (${initEnv.code}): ${initEnv.message || "unknown error"}`,
      rule,
      ctx.secrets,
    );
  }

  const uploadId = initEnv.data?.upload_id?.trim();
  if (!uploadId) {
    throw formatProviderError(
      `Missing upload_id in OpenList multipart/init response for ${relativePath}`,
      rule,
      ctx.secrets,
    );
  }

  if (initEnv.data?.state === "completed") {
    return { remoteVersion: buildRemoteVersion({ size: body.byteLength }) };
  }

  const effectiveChunkSize =
    typeof initEnv.data?.chunk_size === "number" && initEnv.data.chunk_size > 0
      ? Math.floor(initEnv.data.chunk_size)
      : requestedChunkSize;
  const totalChunks =
    typeof initEnv.data?.total_chunks === "number" &&
    initEnv.data.total_chunks > 0
      ? Math.floor(initEnv.data.total_chunks)
      : Math.ceil(body.byteLength / effectiveChunkSize);
  const concurrency = Math.max(
    1,
    Math.floor(multipart.chunkConcurrency ?? 3),
  );

  ctx.log?.(
    `OpenList multipart upload started for ${relativePath}: ${body.byteLength} bytes across ${totalChunks} chunk(s) (chunk=${effectiveChunkSize}, concurrency=${concurrency})`,
  );

  const chunkUrl = buildApiUrl(rule, "/api/fs/multipart/chunk");
  return runMultipartUpload<void>({
    body,
    chunkSizeBytes: effectiveChunkSize,
    partCount: totalChunks,
    chunkConcurrency: concurrency,
    isCancelled: ctx.isCancelled,
    log: ctx.log,
    rule,
    secrets: ctx.secrets,
    abortErrorLabel: `OpenList multipart/abort failed for ${relativePath}`,
    abort: async () => {
      await providerRequest(
        provider,
        rule,
        { ...ctx, isCancelled: () => false },
        {
          url: buildApiUrl(rule, "/api/fs/multipart/abort"),
          method: "POST",
          headers: { "X-Upload-Id": uploadId },
          label: `OpenList multipart/abort ${relativePath}`,
        },
      );
    },
    uploadPart: async (part) => {
      const chunkRes = await providerRequest(provider, rule, ctx, {
        url: chunkUrl,
        method: "PUT",
        headers: {
          "X-Upload-Id": uploadId,
          "X-Chunk-Index": String(part.index),
        },
        body: part.body,
        contentType: "application/octet-stream",
        label: `OpenList multipart/chunk ${relativePath} #${part.partNumber}/${totalChunks}`,
      });
      const chunkEnv = parseEnvelope<OpenListMultipartSession | null>(
        chunkRes.status,
        chunkRes.text,
        rule,
        ctx.secrets,
        `OpenList multipart/chunk ${relativePath} #${part.index}`,
      );
      if (chunkEnv.code !== 200) {
        throw formatProviderError(
          `OpenList multipart/chunk ${relativePath} #${part.index} failed (${chunkEnv.code}): ${chunkEnv.message || "unknown error"}`,
          rule,
          ctx.secrets,
        );
      }
    },
    finalize: async () => {
      const completeRes = await providerRequest(provider, rule, ctx, {
        url: buildApiUrl(rule, "/api/fs/multipart/complete"),
        method: "POST",
        headers: { "X-Upload-Id": uploadId },
        label: `OpenList multipart/complete ${relativePath}`,
      });
      const completeEnv = parseEnvelope<OpenListMultipartSession | null>(
        completeRes.status,
        completeRes.text,
        rule,
        ctx.secrets,
        `OpenList multipart/complete ${relativePath}`,
      );
      if (completeEnv.code !== 200) {
        throw formatProviderError(
          `OpenList multipart/complete ${relativePath} failed (${completeEnv.code}): ${completeEnv.message || "unknown error"}`,
          rule,
          ctx.secrets,
        );
      }

      let state = completeEnv.data?.state;
      let polls = 0;
      while (
        state &&
        state !== "completed" &&
        !state.startsWith("failed") &&
        state !== "aborted" &&
        polls < OPENLIST_COMPLETE_MAX_POLLS
      ) {
        if (ctx.isCancelled?.()) {
          throw new TransferCancelledError();
        }
        polls++;
        await new Promise((r) =>
          window.setTimeout(r, OPENLIST_COMPLETE_POLL_INTERVAL_MS),
        );
        const statusRes = await providerRequest(provider, rule, ctx, {
          url: buildApiUrl(
            rule,
            `/api/fs/multipart/status?upload_id=${encodeURIComponent(uploadId)}`,
          ),
          method: "GET",
          label: `OpenList multipart/status ${relativePath}`,
        });
        const statusEnv = parseEnvelope<OpenListMultipartSession | null>(
          statusRes.status,
          statusRes.text,
          rule,
          ctx.secrets,
          `OpenList multipart/status ${relativePath}`,
        );
        if (statusEnv.code === 404) {
          // OpenList removes completed sessions immediately after finishing.
          state = "completed";
          break;
        }
        if (statusEnv.code !== 200) {
          throw formatProviderError(
            `OpenList multipart/status ${relativePath} failed (${statusEnv.code}): ${statusEnv.message || "unknown error"}`,
            rule,
            ctx.secrets,
          );
        }
        state = statusEnv.data?.state;
      }

      if (state && state !== "completed") {
        throw formatProviderError(
          `OpenList multipart upload ${relativePath} ended in state "${state}"`,
          rule,
          ctx.secrets,
        );
      }

      return {
        remoteVersion: buildRemoteVersion({ size: body.byteLength }),
      };
    },
  });
}
