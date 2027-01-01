import { buildRemoteVersion } from "../../core/rules";
import type { OpenListRule } from "../../core/types";
import {
  formatProviderError,
  TransferCancelledError,
  type ProviderRequestOptions,
} from "../shared/http";
import { runMultipartUpload } from "../shared/operations";
import type {
  MultipartUploadConfig,
  ObjectTransferContext,
  PutObjectOptions,
  PutObjectResult,
} from "../types";

const OPENLIST_MULTIPART_MIN_CHUNK_BYTES = 1024 * 1024;
const OPENLIST_COMPLETE_POLL_INTERVAL_MS = 500;
const OPENLIST_COMPLETE_MAX_POLLS = 20;
const UNSUPPORTED_HTTP_STATUSES = new Set([404, 405, 501]);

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

export function formatOpenListFailure(
  label: string,
  code: number,
  message: string,
): string {
  return `${label} failed (${code}): ${message || "unknown error"}`;
}

type OpenListRequestApiFn = <T = unknown>(
  apiPath: string,
  ctx: ObjectTransferContext,
  req: Omit<ProviderRequestOptions, "url"> & {
    requireOk?: boolean;
    rawOnStatuses?: ReadonlySet<number>;
  },
) => Promise<{ status: number; env: OpenListEnvelope<T> | null }>;

function isOpenListMultipartUnsupported(
  httpStatus: number,
  code?: number,
  message?: string,
): boolean {
  if (
    UNSUPPORTED_HTTP_STATUSES.has(httpStatus) ||
    (code !== undefined && UNSUPPORTED_HTTP_STATUSES.has(code))
  ) {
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

/**
 * Attempts OpenList native multipart upload (`/api/fs/multipart/*`).
 * Returns null only when the server explicitly does not support or disables multipart upload
 * so the caller can fall back cleanly to `PUT /api/fs/put`.
 */
export async function tryOpenListMultipartUpload(
  requestApi: OpenListRequestApiFn,
  rule: OpenListRule,
  fullPath: string,
  relativePath: string,
  body: ArrayBuffer,
  multipart: MultipartUploadConfig,
  ctx: PutObjectOptions,
): Promise<PutObjectResult | null> {
  const requestedChunkSize = Math.max(
    OPENLIST_MULTIPART_MIN_CHUNK_BYTES,
    Math.floor(multipart.chunkSizeBytes),
  );
  const { status: initStatus, env: initEnv } =
    await requestApi<OpenListMultipartSession | null>(
      "/api/fs/multipart/init",
      ctx,
      {
        method: "POST",
        headers: {
          "File-Path": encodeURIComponent(fullPath),
          "X-File-Size": String(body.byteLength),
          "X-Chunk-Size": String(requestedChunkSize),
          Overwrite: "true",
        },
        label: `OpenList multipart/init ${relativePath}`,
        rawOnStatuses: UNSUPPORTED_HTTP_STATUSES,
      },
    );

  if (!initEnv) {
    ctx.log?.(
      `OpenList multipart upload returned HTTP ${initStatus}; falling back to PUT /api/fs/put`,
    );
    return null;
  }

  if (initEnv.code !== 200) {
    if (
      isOpenListMultipartUnsupported(initStatus, initEnv.code, initEnv.message)
    ) {
      ctx.log?.(
        `OpenList multipart upload unavailable (${initEnv.code}: ${initEnv.message}); falling back to PUT /api/fs/put`,
      );
      return null;
    }
    throw formatProviderError(
      formatOpenListFailure(
        `OpenList multipart/init ${relativePath}`,
        initEnv.code,
        initEnv.message,
      ),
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
  const concurrency = Math.max(1, Math.floor(multipart.chunkConcurrency ?? 3));

  ctx.log?.(
    `OpenList multipart upload started for ${relativePath}: ${body.byteLength} bytes across ${totalChunks} chunk(s) (chunk=${effectiveChunkSize}, concurrency=${concurrency})`,
  );

  return runMultipartUpload<void>({
    body,
    chunkSizeBytes: effectiveChunkSize,
    partCount: totalChunks,
    chunkConcurrency: concurrency,
    isCancelled: ctx.isCancelled,
    log: ctx.log,
    onProgress: ctx.onProgress,
    rule,
    secrets: ctx.secrets,
    abortErrorLabel: `OpenList multipart/abort failed for ${relativePath}`,
    abort: async () => {
      await requestApi(
        "/api/fs/multipart/abort",
        { ...ctx, isCancelled: () => false },
        {
          method: "POST",
          headers: { "X-Upload-Id": uploadId },
          label: `OpenList multipart/abort ${relativePath}`,
          rawOnStatuses: UNSUPPORTED_HTTP_STATUSES,
        },
      );
    },
    uploadPart: async (part) => {
      await requestApi("/api/fs/multipart/chunk", ctx, {
        method: "PUT",
        headers: {
          "X-Upload-Id": uploadId,
          "X-Chunk-Index": String(part.index),
        },
        body: part.body,
        contentType: "application/octet-stream",
        label: `OpenList multipart/chunk ${relativePath} #${part.index}`,
        requireOk: true,
      });
    },
    finalize: async () => {
      const { env: completeEnv } =
        await requestApi<OpenListMultipartSession | null>(
          "/api/fs/multipart/complete",
          ctx,
          {
            method: "POST",
            headers: { "X-Upload-Id": uploadId },
            label: `OpenList multipart/complete ${relativePath}`,
            requireOk: true,
          },
        );

      let state = completeEnv?.data?.state;
      let sessionError = completeEnv?.data?.error?.trim() || "";
      let polls = 0;
      while (
        state &&
        state !== "completed" &&
        !state.startsWith("failed") &&
        state !== "aborted" &&
        polls < OPENLIST_COMPLETE_MAX_POLLS
      ) {
        if (ctx.isCancelled?.()) throw new TransferCancelledError();
        polls++;
        await new Promise((r) =>
          window.setTimeout(r, OPENLIST_COMPLETE_POLL_INTERVAL_MS),
        );
        const { env: statusEnv } =
          await requestApi<OpenListMultipartSession | null>(
            `/api/fs/multipart/status?upload_id=${encodeURIComponent(uploadId)}`,
            ctx,
            {
              method: "GET",
              label: `OpenList multipart/status ${relativePath}`,
              rawOnStatuses: new Set([404]),
            },
          );
        if (!statusEnv || statusEnv.code === 404) {
          state = "completed";
          break;
        }
        if (statusEnv.code !== 200) {
          throw formatProviderError(
            formatOpenListFailure(
              `OpenList multipart/status ${relativePath}`,
              statusEnv.code,
              statusEnv.message,
            ),
            rule,
            ctx.secrets,
          );
        }
        state = statusEnv.data?.state;
        if (statusEnv.data?.error?.trim()) {
          sessionError = statusEnv.data.error.trim();
        }
      }

      if (state && state !== "completed") {
        const detail = sessionError ? `: ${sessionError}` : "";
        throw formatProviderError(
          `OpenList multipart upload ${relativePath} ended in state "${state}"${detail}`,
          rule,
          ctx.secrets,
        );
      }

      return { remoteVersion: buildRemoteVersion({ size: body.byteLength }) };
    },
  });
}
