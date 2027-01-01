import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { RequestUrlParam, RequestUrlResponse, Vault } from "obsidian";
import { TFile } from "./mocks/obsidian";
import { downloadAndHydrateFile } from "../src/download";
import {
  buildS3ListUrl,
  extractRelativePathFromS3Key,
  s3Provider,
} from "../src/providers/s3";
import {
  buildS3BucketBaseUrl,
  buildS3ObjectUrl,
  encodeS3PathSegments,
} from "../src/providers/s3/meta";
import {
  EMPTY_PAYLOAD_SHA256,
  signS3Request,
} from "../src/providers/s3/signing";
import { parseListObjectsV2Xml } from "../src/providers/s3/xml";
import {
  createMapSecretResolver,
  createObsidianSecretResolver,
} from "../src/core/secrets";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import { syncPlaceholdersForRule } from "../src/download/placeholder-sync";
import type { AttachmentsOnDemandSettings, S3Rule } from "../src/core/types";

const TEST_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const TEST_SESSION_TOKEN = "FwoGZXIvYXdzEBYaDExampleToken";

const baseS3Secrets = createMapSecretResolver({
  "s3-main-secret": TEST_SECRET_ACCESS_KEY,
  "s3-session-token": TEST_SESSION_TOKEN,
  "sensitive-session": "SENSITIVE_SESSION_TOKEN_999",
});

const baseS3Rule: S3Rule = {
  id: "s3-r1",
  provider: "s3",
  localFolder: "_ignore/s3",
  enabled: true,
  endpoint: "http://127.0.0.1:9000",
  region: "us-east-1",
  bucket: "my-bucket",
  prefix: "vault/assets",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKeySecretId: "s3-main-secret",
  pathStyle: true,
  customHeaders: {},
};

function referenceSigV4(params: {
  method: string;
  canonicalUri: string;
  canonicalQuery: string;
  canonicalHeaders: string;
  signedHeaders: string;
  payloadHash: string;
  datetime: string;
  region: string;
  service: string;
  secretAccessKey: string;
}): string {
  const dateStamp = params.datetime.slice(0, 8);
  const scope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    params.canonicalQuery,
    `${params.canonicalHeaders}\n`,
    params.signedHeaders,
    params.payloadHash,
  ].join("\n");

  const canonicalHash = createHash("sha256")
    .update(canonicalRequest, "utf8")
    .digest("hex");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    params.datetime,
    scope,
    canonicalHash,
  ].join("\n");

  const hmac = (key: string | Buffer, data: string): Buffer =>
    createHmac("sha256", key).update(data, "utf8").digest();

  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, params.region);
  const kService = hmac(kRegion, params.service);
  const kSigning = hmac(kService, "aws4_request");
  return hmac(kSigning, stringToSign).toString("hex");
}

function createFakeVault(initialFiles: Record<string, Uint8Array>) {
  const files = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const dirs = new Set<string>();
  const tfiles = new Map<string, TFile>();
  let mtimeCounter = 2000;

  for (const [p, data] of files.entries()) {
    tfiles.set(p, new TFile(p, data.byteLength, mtimeCounter++));
  }

  const adapter = {
    async exists(path: string): Promise<boolean> {
      return files.has(path) || dirs.has(path);
    },
    async mkdir(path: string): Promise<void> {
      dirs.add(path);
    },
    async rmdir(path: string): Promise<void> {
      dirs.delete(path);
    },
    async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
      const bytes = new Uint8Array(data.slice(0));
      files.set(path, bytes);
      const tf = tfiles.get(path);
      if (tf) {
        tf.stat.size = bytes.byteLength;
        tf.stat.mtime = mtimeCounter++;
      }
    },
    async appendBinary(path: string, data: ArrayBuffer): Promise<void> {
      const prev = files.get(path) ?? new Uint8Array(0);
      const next = new Uint8Array(prev.byteLength + data.byteLength);
      next.set(prev, 0);
      next.set(new Uint8Array(data), prev.byteLength);
      files.set(path, next);
    },
    async remove(path: string): Promise<void> {
      files.delete(path);
      tfiles.delete(path);
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      const data = files.get(oldPath);
      if (!data) throw new Error("Source missing");
      files.delete(oldPath);
      files.set(newPath, data);
      tfiles.set(newPath, new TFile(newPath, data.byteLength, mtimeCounter++));
    },
    async stat(path: string) {
      const data = files.get(path);
      if (!data) return null;
      return {
        type: "file" as const,
        size: data.byteLength,
        mtime: mtimeCounter,
        ctime: 1000,
      };
    },
    async list(dir: string) {
      const out: string[] = [];
      for (const p of files.keys()) {
        if (p.startsWith(dir + "/")) out.push(p);
      }
      return { files: out, folders: [] };
    },
  };

  const vault = {
    adapter,
    async createFolder(p: string) {
      dirs.add(p);
    },
    async createBinary(p: string, buf: ArrayBuffer) {
      const bytes = new Uint8Array(buf);
      files.set(p, bytes);
      tfiles.set(p, new TFile(p, bytes.byteLength, mtimeCounter++));
    },
    async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
      await adapter.writeBinary(file.path, data);
    },
    async delete(file: TFile) {
      files.delete(file.path);
      tfiles.delete(file.path);
    },
    getFiles() {
      return Array.from(tfiles.values());
    },
  } as unknown as Vault;

  return { vault, files, dirs, tfiles };
}

describe("S3 URL building & key helpers", () => {
  it("builds path-style and virtual-host style URLs including ports, base paths, and RFC3986 encoding", () => {
    expect(buildS3BucketBaseUrl(baseS3Rule)).toBe(
      "http://127.0.0.1:9000/my-bucket",
    );
    expect(buildS3ObjectUrl(baseS3Rule, "pics/12月 (1) + a!b'c*d.jpg")).toBe(
      "http://127.0.0.1:9000/my-bucket/vault/assets/pics/12%E6%9C%88%20%281%29%20%2B%20a%21b%27c%2Ad.jpg",
    );
    expect(buildS3ListUrl(baseS3Rule, { continuationToken: "tok/1+2=" })).toBe(
      "http://127.0.0.1:9000/my-bucket?list-type=2&prefix=vault%2Fassets%2F&continuation-token=tok%2F1%2B2%3D",
    );

    const vhostRule: S3Rule = {
      ...baseS3Rule,
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      region: "eu-central-1",
      prefix: "",
      pathStyle: false,
    };
    expect(buildS3BucketBaseUrl(vhostRule)).toBe(
      "https://my-bucket.s3.eu-central-1.amazonaws.com",
    );
    expect(buildS3ObjectUrl(vhostRule, "folder/c%20d.png")).toBe(
      "https://my-bucket.s3.eu-central-1.amazonaws.com/folder/c%2520d.png",
    );
    expect(buildS3ListUrl(vhostRule)).toBe(
      "https://my-bucket.s3.eu-central-1.amazonaws.com/?list-type=2",
    );

    const basePathRule: S3Rule = {
      ...baseS3Rule,
      endpoint: "https://storage.example.com/s3-gateway/",
      pathStyle: true,
    };
    expect(buildS3BucketBaseUrl(basePathRule)).toBe(
      "https://storage.example.com/s3-gateway/my-bucket",
    );

    expect(encodeS3PathSegments("a/b #1?2/c.jpg")).toBe("a/b%20%231%3F2/c.jpg");
  });

  it("extracts safe relative paths and rejects folder markers, out-of-prefix keys, and traversal", () => {
    expect(
      extractRelativePathFromS3Key("vault/assets/pics/1.jpg", "vault/assets"),
    ).toBe("pics/1.jpg");
    expect(
      extractRelativePathFromS3Key("vault/assets/", "vault/assets"),
    ).toBeNull();
    expect(
      extractRelativePathFromS3Key("vault/assets/sub/", "vault/assets"),
    ).toBeNull();
    expect(
      extractRelativePathFromS3Key("vault/assets_other/1.jpg", "vault/assets"),
    ).toBeNull();
    expect(
      extractRelativePathFromS3Key(
        "vault/assets/../secret.jpg",
        "vault/assets",
      ),
    ).toBeNull();
    expect(
      extractRelativePathFromS3Key("vault/assets/a\\b.jpg", "vault/assets"),
    ).toBeNull();
    expect(extractRelativePathFromS3Key("root.jpg", "")).toBe("root.jpg");
  });
});

describe("S3 SigV4 signing vectors", () => {
  it("matches exact AWS SigV4 signature vector covering Range, non-default port host, empty payload hash, and session token", async () => {
    const datetime = "20261221T120000Z";
    const ruleWithToken: S3Rule = {
      ...baseS3Rule,
      sessionTokenSecretId: "s3-session-token",
      customHeaders: {
        "CF-Access-Client-Id": "cf-id-1",
        Authorization: "Basic should-not-override-sigv4",
      },
    };
    const url = buildS3ObjectUrl(ruleWithToken, "pics/hello (1)+2.jpg");

    const prepared = await signS3Request(
      ruleWithToken,
      {
        url,
        method: "GET",
        headers: {
          "Accept-Encoding": "identity",
          Range: "bytes=0-1023",
        },
      },
      baseS3Secrets,
      { datetime },
    );

    const expectedSig = referenceSigV4({
      method: "GET",
      canonicalUri: "/my-bucket/vault/assets/pics/hello%20%281%29%2B2.jpg",
      canonicalQuery: "",
      canonicalHeaders: [
        "host:127.0.0.1:9000",
        "range:bytes=0-1023",
        `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}`,
        `x-amz-date:${datetime}`,
        `x-amz-security-token:${TEST_SESSION_TOKEN}`,
      ].join("\n"),
      signedHeaders:
        "host;range;x-amz-content-sha256;x-amz-date;x-amz-security-token",
      payloadHash: EMPTY_PAYLOAD_SHA256,
      datetime,
      region: "us-east-1",
      service: "s3",
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
    });

    expect(prepared.headers["Authorization"]).toBe(
      `AWS4-HMAC-SHA256 Credential=${ruleWithToken.accessKeyId}/20261221/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=${expectedSig}`,
    );
    expect(prepared.headers["X-Amz-Date"]).toBe(datetime);
    expect(prepared.headers["X-Amz-Content-Sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
    expect(prepared.headers["X-Amz-Security-Token"]).toBe(TEST_SESSION_TOKEN);
    expect(prepared.headers["Range"]).toBe("bytes=0-1023");
    expect(prepared.headers["Accept-Encoding"]).toBe("identity");
    expect(prepared.headers["CF-Access-Client-Id"]).toBe("cf-id-1");
  });

  it("matches exact AWS SigV4 signature vector for ListObjectsV2 sorted query parameters and resolves via Obsidian app.secretStorage", async () => {
    const datetime = "20261221T120000Z";
    const listUrl = buildS3ListUrl(baseS3Rule, {
      continuationToken: "abc/def+ghi=",
      maxKeys: 100,
    });

    const obsidianResolver = createObsidianSecretResolver({
      secretStorage: {
        getSecret: (id: string) =>
          id === "s3-main-secret" ? TEST_SECRET_ACCESS_KEY : null,
      },
    } as never);

    const prepared = await signS3Request(
      baseS3Rule,
      { url: listUrl, method: "GET", headers: {} },
      obsidianResolver,
      { datetime },
    );

    const expectedSig = referenceSigV4({
      method: "GET",
      canonicalUri: "/my-bucket",
      canonicalQuery:
        "continuation-token=abc%2Fdef%2Bghi%3D&list-type=2&max-keys=100&prefix=vault%2Fassets%2F",
      canonicalHeaders: [
        "host:127.0.0.1:9000",
        `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}`,
        `x-amz-date:${datetime}`,
      ].join("\n"),
      signedHeaders: "host;x-amz-content-sha256;x-amz-date",
      payloadHash: EMPTY_PAYLOAD_SHA256,
      datetime,
      region: "us-east-1",
      service: "s3",
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
    });

    expect(prepared.headers["Authorization"]).toContain(
      `Signature=${expectedSig}`,
    );

    // Missing secret in SecretStorage throws a clear error naming only the secret ID
    await expect(
      signS3Request(
        baseS3Rule,
        { url: listUrl, method: "GET", headers: {} },
        createMapSecretResolver({}),
      ),
    ).rejects.toThrow(/s3-main-secret/);
  });
});

describe("S3 ListObjectsV2 XML parsing", () => {
  it("parses standard and namespaced XML, decodes XML entities and optional url EncodingType", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <Name>my-bucket</Name>
      <IsTruncated>true</IsTruncated>
      <NextContinuationToken>tok&amp;1</NextContinuationToken>
      <Contents>
        <Key>vault/assets/a &amp; b&#x27;s.jpg</Key>
        <Size>1234</Size>
        <ETag>&quot;abc123&quot;</ETag>
      </Contents>
    </ListBucketResult>`;

    const page = parseListObjectsV2Xml(xml);
    expect(page).toEqual({
      objects: [
        {
          key: "vault/assets/a & b's.jpg",
          size: 1234,
          etag: '"abc123"',
        },
      ],
      isTruncated: true,
      nextContinuationToken: "tok&1",
    });

    const urlEncodedXml = `<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">
      <s3:EncodingType>url</s3:EncodingType>
      <s3:IsTruncated>true</s3:IsTruncated>
      <s3:NextContinuationToken>1ueGcxLPRx1Tr/XYExHnhbY+abc==</s3:NextContinuationToken>
      <s3:Contents>
        <s3:Key>vault/assets/12%E6%9C%88+pic%2B1.png</s3:Key>
        <s3:Size>42</s3:Size>
      </s3:Contents>
    </s3:ListBucketResult>`;
    const page2 = parseListObjectsV2Xml(urlEncodedXml);
    expect(page2.objects[0].key).toBe("vault/assets/12月 pic+1.png");
    expect(page2.isTruncated).toBe(true);
    // EncodingType=url must not corrupt '+' inside base64 NextContinuationToken.
    expect(page2.nextContinuationToken).toBe("1ueGcxLPRx1Tr/XYExHnhbY+abc==");

    // Preserves leading/trailing spaces inside S3 keys and handles CDATA/comments.
    const spacesXml = `<ListBucketResult>
      <!-- S3 comment -->
      <IsTruncated>false</IsTruncated>
      <Contents>
        <Key><![CDATA[vault/assets/ leading & trailing .png ]]></Key>
        <Size>77</Size>
      </Contents>
    </ListBucketResult>`;
    const page3 = parseListObjectsV2Xml(spacesXml);
    expect(page3.objects).toEqual([
      {
        key: "vault/assets/ leading & trailing .png ",
        size: 77,
        etag: undefined,
      },
    ]);
  });

  it("throws on malformed XML, empty body, HTML pages, and S3 Error responses", () => {
    expect(() => parseListObjectsV2Xml("")).toThrow(/Empty/);
    expect(() =>
      parseListObjectsV2Xml("<html><body>502</body></html>"),
    ).toThrow(/Invalid/);
    expect(() =>
      parseListObjectsV2Xml("<ListBucketResult><Contents><Key>a.jpg</Key>"),
    ).toThrow(/Invalid/);
    expect(() =>
      parseListObjectsV2Xml(
        `<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>`,
      ),
    ).toThrow(/AccessDenied/);
  });
});

describe("S3Provider pagination, sync safety & credential redaction", () => {
  it("handles multi-page pagination, empty intermediate page, duplicate keys, folder markers, and local cleanup", async () => {
    const { vault, files } = createFakeVault({
      "_ignore/s3/stale.png": new Uint8Array(0),
      "_ignore/s3/local-only.jpg": new Uint8Array(2048),
      "_ignore/s3/existing.jpg": new Uint8Array(4096),
    });

    const pages: Record<string, string> = {
      "": `<ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>page-2</NextContinuationToken>
        <Contents><Key>vault/assets/</Key><Size>0</Size></Contents>
        <Contents><Key>vault/assets/existing.jpg</Key><Size>4096</Size></Contents>
        <Contents><Key>vault/assets/pics/12月.png</Key><Size>500</Size></Contents>
        <Contents><Key>vault/assets/readme.txt</Key><Size>10</Size></Contents>
        <Contents><Key>vault/assets_other/leak.jpg</Key><Size>100</Size></Contents>
      </ListBucketResult>`,
      "page-2": `<ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>page-3</NextContinuationToken>
      </ListBucketResult>`,
      "page-3": `<ListBucketResult>
        <IsTruncated>false</IsTruncated>
        <Contents><Key>vault/assets/pics/12月.png</Key><Size>500</Size></Contents>
        <Contents><Key>vault/assets/video.mp4</Key><Size>9000</Size></Contents>
      </ListBucketResult>`,
    };

    const requestFn = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      expect(req.headers?.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      const token =
        new URL(req.url).searchParams.get("continuation-token") ?? "";
      return {
        status: 200,
        headers: { "content-type": "application/xml" },
        text: pages[token] ?? "",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      };
    };

    const localOnly: string[] = [];
    const summary = await syncPlaceholdersForRule(
      vault,
      baseS3Rule,
      ["jpg", "png", "mp4"],
      {
        requestFn,
        secrets: baseS3Secrets,
        onLocalOnlyFile: (path) => localOnly.push(path),
      },
    );

    expect(summary.errors).toEqual([]);
    expect(summary.scannedDirs).toBe(3);
    expect(summary.remoteMatchedFiles).toBe(3);
    expect(summary.created).toBe(2);
    expect(summary.skippedExisting).toBe(1);
    expect(summary.removedPlaceholders).toBe(1);
    expect(summary.localOnlyFiles).toBe(1);
    expect(localOnly).toEqual(["_ignore/s3/local-only.jpg"]);
    expect(files.get("_ignore/s3/local-only.jpg")?.byteLength).toBe(2048);
    expect(files.get("_ignore/s3/existing.jpg")?.byteLength).toBe(4096);
    expect(files.get("_ignore/s3/pics/12月.png")?.byteLength).toBe(0);
    expect(files.get("_ignore/s3/video.mp4")?.byteLength).toBe(0);
    expect(files.has("_ignore/s3/readme.txt")).toBe(false);
    expect(files.has("_ignore/s3/stale.png")).toBe(false);
  });

  it("detects pagination token loops and skips all local cleanup", async () => {
    const { vault, tfiles } = createFakeVault({
      "_ignore/s3/keep-placeholder.png": new Uint8Array(0),
      "_ignore/s3/keep-local.jpg": new Uint8Array(1024),
    });

    const requestFn = async (): Promise<RequestUrlResponse> => ({
      status: 200,
      headers: {},
      text: `<ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>loop-token</NextContinuationToken>
        <Contents><Key>vault/assets/a.jpg</Key><Size>100</Size></Contents>
      </ListBucketResult>`,
      arrayBuffer: new ArrayBuffer(0),
      json: null,
    });

    const localOnly: string[] = [];
    const summary = await syncPlaceholdersForRule(
      vault,
      baseS3Rule,
      ["jpg", "png"],
      {
        requestFn,
        secrets: baseS3Secrets,
        onLocalOnlyFile: (path) => {
          localOnly.push(path);
        },
      },
    );

    expect(summary.errors.some((e) => e.includes("loop"))).toBe(true);
    expect(summary.removedPlaceholders).toBe(0);
    expect(summary.localOnlyFiles).toBe(0);
    expect(localOnly).toEqual([]);
    expect(tfiles.has("_ignore/s3/keep-placeholder.png")).toBe(true);
    expect(tfiles.has("_ignore/s3/keep-local.jpg")).toBe(true);
  });

  it("skips local cleanup when IsTruncated=true lacks NextContinuationToken or page 2 fails", async () => {
    const { vault, tfiles } = createFakeVault({
      "_ignore/s3/orphan.png": new Uint8Array(0),
      "_ignore/s3/local.jpg": new Uint8Array(2048),
    });

    const missingTokenFn = async (): Promise<RequestUrlResponse> => ({
      status: 200,
      headers: {},
      text: `<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>`,
      arrayBuffer: new ArrayBuffer(0),
      json: null,
    });

    const s1 = await syncPlaceholdersForRule(
      vault,
      baseS3Rule,
      ["jpg", "png"],
      {
        requestFn: missingTokenFn,
        secrets: baseS3Secrets,
        onLocalOnlyFile: () => {
          throw new Error("should not report local-only on incomplete list");
        },
      },
    );
    expect(s1.errors.length).toBe(1);
    expect(s1.removedPlaceholders).toBe(0);
    expect(s1.localOnlyFiles).toBe(0);

    let call = 0;
    const failPage2Fn = async (): Promise<RequestUrlResponse> => {
      call++;
      if (call === 1) {
        return {
          status: 200,
          headers: {},
          text: `<ListBucketResult>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>p2</NextContinuationToken>
          </ListBucketResult>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      }
      return {
        status: 503,
        headers: {},
        text: "Service Unavailable",
        arrayBuffer: new ArrayBuffer(0),
        json: null,
      };
    };

    const s2 = await syncPlaceholdersForRule(
      vault,
      baseS3Rule,
      ["jpg", "png"],
      {
        requestFn: failPage2Fn,
        secrets: baseS3Secrets,
        retryDelayBaseMs: 0,
        onLocalOnlyFile: () => {
          throw new Error("should not report local-only on page 2 failure");
        },
      },
    );
    expect(s2.errors.length).toBe(1);
    expect(s2.removedPlaceholders).toBe(0);
    expect(s2.localOnlyFiles).toBe(0);
    expect(tfiles.size).toBe(2);
  });

  it("never leaks S3 accessKeyId, secretAccessKey, or sessionToken in logs or errors", async () => {
    const ruleWithSecrets: S3Rule = {
      ...baseS3Rule,
      sessionTokenSecretId: "sensitive-session",
    };
    const { vault } = createFakeVault({});
    const logs: string[] = [];

    const throwingRequestFn = async (): Promise<RequestUrlResponse> => {
      throw new Error(
        `Network failed with ${ruleWithSecrets.accessKeyId} and ${TEST_SECRET_ACCESS_KEY} and SENSITIVE_SESSION_TOKEN_999`,
      );
    };

    const summary = await syncPlaceholdersForRule(
      vault,
      ruleWithSecrets,
      ["jpg"],
      {
        requestFn: throwingRequestFn,
        secrets: baseS3Secrets,
        log: (msg, ...args) => logs.push([msg, ...args.map(String)].join(" ")),
      },
    );

    const combined = [...logs, ...summary.errors].join("\n");
    expect(combined).not.toContain(ruleWithSecrets.accessKeyId);
    expect(combined).not.toContain(TEST_SECRET_ACCESS_KEY);
    expect(combined).not.toContain("SENSITIVE_SESSION_TOKEN_999");
  });
});

describe("S3 Range chunked downloads via downloadAndHydrateFile", () => {
  it("re-signs every 206 Range chunk with Range included in SignedHeaders and distinct signatures", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/s3/big.mp4": new Uint8Array(0),
    });

    const chunkLen = 256 * 1024;
    const total = chunkLen * 3 + 1234;
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i++) payload[i] = i % 251;

    const seenAuthHeaders: string[] = [];
    const seenRanges: string[] = [];

    const s3RangeServer = async (
      req: RequestUrlParam,
    ): Promise<RequestUrlResponse> => {
      const auth = req.headers?.Authorization ?? "";
      const range = req.headers?.Range ?? "";
      seenAuthHeaders.push(auth);
      seenRanges.push(range);

      // Verify SigV4 SignedHeaders includes range, host, x-amz-content-sha256, x-amz-date
      expect(auth).toContain(
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date",
      );
      expect(req.headers?.["X-Amz-Content-Sha256"]).toBe(EMPTY_PAYLOAD_SHA256);

      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      expect(m).not.toBeNull();
      const start = Number(m![1]);
      const end = Math.min(Number(m![2]), total - 1);
      return {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${start}-${end}/${total}`,
        },
        arrayBuffer: payload.slice(start, end + 1).buffer,
        text: "",
        json: null,
      };
    };

    const settings: AttachmentsOnDemandSettings = {
      ...DEFAULT_SETTINGS,
      chunkSizeMB: 0.25,
      chunkConcurrency: 2,
    };

    const res = await downloadAndHydrateFile(
      tfiles.get("_ignore/s3/big.mp4")!,
      s3Provider.buildObjectUrl(baseS3Rule, "big.mp4"),
      baseS3Rule,
      {
        vault,
        settings,
        isCancelled: () => false,
        log: () => {},
        requestFn: s3RangeServer,
        secrets: baseS3Secrets,
      },
    );

    expect(res).toMatchObject({ bytesWritten: total, streamed: true });
    expect(seenRanges).toHaveLength(4);
    // Every chunk must have a distinct SigV4 signature because Range is signed!
    const uniqueSignatures = new Set(
      seenAuthHeaders.map((a) => /Signature=([0-9a-f]+)/.exec(a)?.[1]),
    );
    expect(uniqueSignatures.size).toBe(4);
    expect(files.get("_ignore/s3/big.mp4")?.byteLength).toBe(total);
  });

  it("supports 200 OK non-Range fallback and enforces maxNonRangeFallbackMB for S3", async () => {
    const { vault, files, tfiles } = createFakeVault({
      "_ignore/s3/small.jpg": new Uint8Array(0),
      "_ignore/s3/huge.mp4": new Uint8Array(0),
    });

    const smallPayload = new Uint8Array(1024);
    smallPayload[0] = 0xff;
    smallPayload[1] = 0xd8;

    const smallRes = await downloadAndHydrateFile(
      tfiles.get("_ignore/s3/small.jpg")!,
      s3Provider.buildObjectUrl(baseS3Rule, "small.jpg"),
      baseS3Rule,
      {
        vault,
        settings: DEFAULT_SETTINGS,
        isCancelled: () => false,
        log: () => {},
        secrets: baseS3Secrets,
        requestFn: async (req) => {
          expect(req.headers?.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
          return {
            status: 200,
            headers: { "content-type": "image/jpeg" },
            arrayBuffer: smallPayload.slice(0).buffer,
            text: "",
            json: null,
          };
        },
      },
    );
    expect(smallRes).toMatchObject({ bytesWritten: 1024, streamed: false });
    expect(files.get("_ignore/s3/small.jpg")?.byteLength).toBe(1024);

    const hugePayload = new Uint8Array(2 * 1024 * 1024);
    await expect(
      downloadAndHydrateFile(
        tfiles.get("_ignore/s3/huge.mp4")!,
        s3Provider.buildObjectUrl(baseS3Rule, "huge.mp4"),
        baseS3Rule,
        {
          vault,
          settings: { ...DEFAULT_SETTINGS, maxNonRangeFallbackMB: 1 },
          isCancelled: () => false,
          log: () => {},
          secrets: baseS3Secrets,
          requestFn: async () => ({
            status: 200,
            headers: { "content-type": "video/mp4" },
            arrayBuffer: hugePayload.slice(0).buffer,
            text: "",
            json: null,
          }),
        },
      ),
    ).rejects.toThrow(/exceeds Non-Range fallback limit/);
    expect(files.get("_ignore/s3/huge.mp4")?.byteLength).toBe(0);
  });

  it("rejects S3Provider.list() early when ctx.secrets is missing the configured secret", async () => {
    let requests = 0;
    const emptySecrets = createMapSecretResolver({});
    const res = await s3Provider.list(baseS3Rule, {
      extensions: ["jpg"],
      secrets: emptySecrets,
      isCancelled: () => false,
      log: () => {},
      requestFn: async () => {
        requests++;
        return {
          status: 200,
          headers: {},
          text: "<ListBucketResult/>",
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });

    expect(res.complete).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
    expect(requests).toBe(0);
  });

  it("probes single object via ListObjectsV2(prefix=fullKey, max-keys=1) and shallow-lists directory with maxPages budget", async () => {
    const seenUrls: string[] = [];

    // 1. Exact key match (ignores neighbor prefix key like photo.jpg.bak)
    const neighborOnly = await s3Provider.statObject(
      baseS3Rule,
      "pics/photo.jpg",
      {
        secrets: baseS3Secrets,
        retryDelayBaseMs: 0,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          seenUrls.push(req.url);
          expect(req.method).toBe("GET");
          expect(req.headers?.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
          return {
            status: 200,
            headers: {},
            text: `<?xml version="1.0" encoding="UTF-8"?>
            <ListBucketResult>
              <IsTruncated>false</IsTruncated>
              <Contents>
                <Key>vault/assets/pics/photo.jpg.bak</Key>
                <Size>999</Size>
                <ETag>"other"</ETag>
              </Contents>
            </ListBucketResult>`,
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );
    expect(neighborOnly).toEqual({ exists: false });
    const parsedUrl = new URL(seenUrls[0]);
    expect(parsedUrl.searchParams.get("list-type")).toBe("2");
    expect(parsedUrl.searchParams.get("prefix")).toBe(
      "vault/assets/pics/photo.jpg",
    );
    expect(parsedUrl.searchParams.get("max-keys")).toBe("1");

    // 2. Exact match including 0-byte object
    const exactMatch = await s3Provider.statObject(
      baseS3Rule,
      "pics/zero.jpg",
      {
        secrets: baseS3Secrets,
        retryDelayBaseMs: 0,
        requestFn: async () => ({
          status: 200,
          headers: {},
          text: `<?xml version="1.0" encoding="UTF-8"?>
          <ListBucketResult>
            <IsTruncated>false</IsTruncated>
            <Contents>
              <Key>vault/assets/pics/zero.jpg</Key>
              <Size>0</Size>
              <ETag>"d41d8cd98f00b204e9800998ecf8427e"</ETag>
            </Contents>
          </ListBucketResult>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        }),
      },
    );
    expect(exactMatch).toEqual({
      exists: true,
      contentLength: 0,
      etag: '"d41d8cd98f00b204e9800998ecf8427e"',
    });

    // 3. listDirectory with delimiter=/ across 2 pages within maxPages budget
    let pageCalls = 0;
    const dirMap = await s3Provider.listDirectory(baseS3Rule, "pics", {
      secrets: baseS3Secrets,
      retryDelayBaseMs: 0,
      maxPages: 2,
      requestFn: async (req) => {
        pageCalls++;
        const u = new URL(req.url);
        expect(u.searchParams.get("prefix")).toBe("vault/assets/pics/");
        expect(u.searchParams.get("delimiter")).toBe("/");
        if (pageCalls === 1) {
          return {
            status: 200,
            headers: {},
            text: `<?xml version="1.0" encoding="UTF-8"?>
              <ListBucketResult>
                <IsTruncated>true</IsTruncated>
                <NextContinuationToken>tok-2</NextContinuationToken>
                <Contents><Key>vault/assets/pics/a.jpg</Key><Size>100</Size><ETag>"e1"</ETag></Contents>
                <Contents><Key>vault/assets/pics/sub/nested.jpg</Key><Size>50</Size></Contents>
              </ListBucketResult>`,
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        expect(u.searchParams.get("continuation-token")).toBe("tok-2");
        return {
          status: 200,
          headers: {},
          text: `<?xml version="1.0" encoding="UTF-8"?>
            <ListBucketResult>
              <IsTruncated>false</IsTruncated>
              <Contents><Key>vault/assets/pics/b.jpg</Key><Size>200</Size><ETag>"e2"</ETag></Contents>
            </ListBucketResult>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(pageCalls).toBe(2);
    expect(dirMap).not.toBeNull();
    expect(Array.from(dirMap!.entries())).toEqual([
      ["pics/a.jpg", { exists: true, contentLength: 100, etag: '"e1"' }],
      ["pics/b.jpg", { exists: true, contentLength: 200, etag: '"e2"' }],
    ]);

    // 4. listDirectory exceeding maxPages budget returns null for clean fallback
    let budgetCalls = 0;
    const exceeded = await s3Provider.listDirectory(baseS3Rule, "pics", {
      secrets: baseS3Secrets,
      retryDelayBaseMs: 0,
      maxPages: 1,
      requestFn: async () => {
        budgetCalls++;
        return {
          status: 200,
          headers: {},
          text: `<?xml version="1.0" encoding="UTF-8"?>
            <ListBucketResult>
              <IsTruncated>true</IsTruncated>
              <NextContinuationToken>more</NextContinuationToken>
              <Contents><Key>vault/assets/pics/a.jpg</Key><Size>100</Size></Contents>
            </ListBucketResult>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(budgetCalls).toBe(1);
    expect(exceeded).toBeNull();
  });

  it("retries transient 503 errors during S3 list()", async () => {
    let attempts = 0;
    const res = await s3Provider.list(baseS3Rule, {
      extensions: ["jpg"],
      secrets: baseS3Secrets,
      isCancelled: () => false,
      log: () => {},
      retryDelayBaseMs: 0,
      requestFn: async () => {
        attempts++;
        if (attempts === 1) {
          return {
            status: 503,
            headers: {},
            text: "Transient 503",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        return {
          status: 200,
          headers: {},
          text: `<?xml version="1.0" encoding="UTF-8"?>
            <ListBucketResult>
              <IsTruncated>false</IsTruncated>
              <Contents><Key>vault/assets/ok.jpg</Key><Size>456</Size></Contents>
            </ListBucketResult>`,
          arrayBuffer: new ArrayBuffer(0),
          json: null,
        };
      },
    });
    expect(attempts).toBe(2);
    expect(res.complete).toBe(true);
    expect(res.entries).toEqual([
      { relativePath: "ok.jpg", size: 456, etag: undefined },
    ]);
  });
});

describe("S3 multipart upload (s3Provider.putObject with ctx.multipart)", () => {
  const rule: S3Rule = {
    id: "s3-mp",
    provider: "s3",
    localFolder: "_ignore/assets",
    enabled: true,
    endpoint: "https://s3.us-east-1.amazonaws.com",
    region: "us-east-1",
    bucket: "my-bucket",
    prefix: "vault/assets",
    accessKeyId: "AKIAEXAMPLE123",
    secretAccessKeySecretId: "s3-secret",
    pathStyle: true,
    customHeaders: {},
  };
  const secrets = createMapSecretResolver({
    "s3-secret": "secret-access-key-value-123",
  });

  function makeBuffer(size: number): ArrayBuffer {
    const u8 = new Uint8Array(size);
    for (let i = 0; i < size; i++) u8[i] = i % 251;
    return u8.buffer;
  }

  it("uses single PUT when ctx.multipart is not provided", async () => {
    const calls: string[] = [];
    const res = await s3Provider.putObject(
      rule,
      "small.bin",
      makeBuffer(1024),
      {
        secrets,
        requestFn: async (req) => {
          calls.push(`${req.method ?? "GET"} ${req.url}`);
          return {
            status: 200,
            headers: { etag: '"single-etag"' },
            text: "",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^PUT /);
    expect(calls[0]).not.toContain("uploadId=");
    expect(res.etag).toBe('"single-etag"');
    expect(res.remoteVersion).toBe("etag:single-etag");
  });

  it("initiates, uploads parts with concurrency, and completes multipart upload when body exceeds chunkSizeBytes", async () => {
    const body = makeBuffer(2500);
    const seenParts = new Map<number, Uint8Array>();
    let completeXml = "";
    let initCalls = 0;
    let completeCalls = 0;
    let abortCalls = 0;

    const res = await s3Provider.putObject(rule, "big.bin", body, {
      secrets,
      multipart: { chunkSizeBytes: 1000, chunkConcurrency: 2 },
      retryDelayBaseMs: 0,
      requestFn: async (req): Promise<RequestUrlResponse> => {
        const url = new URL(req.url);
        const method = req.method ?? "GET";
        if (method === "POST" && url.searchParams.has("uploads")) {
          initCalls++;
          return {
            status: 200,
            headers: {},
            text: `<?xml version="1.0" encoding="UTF-8"?>
              <InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
                <Bucket>my-bucket</Bucket>
                <Key>vault/assets/big.bin</Key>
                <UploadId>upload-123</UploadId>
              </InitiateMultipartUploadResult>`,
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        if (method === "PUT" && url.searchParams.has("partNumber")) {
          const partNumber = Number(url.searchParams.get("partNumber"));
          expect(url.searchParams.get("uploadId")).toBe("upload-123");
          seenParts.set(partNumber, new Uint8Array(req.body as ArrayBuffer));
          return {
            status: 200,
            headers: { etag: `"part-etag-${partNumber}"` },
            text: "",
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        if (
          method === "POST" &&
          url.searchParams.get("uploadId") === "upload-123"
        ) {
          completeCalls++;
          completeXml = new TextDecoder().decode(req.body as ArrayBuffer);
          return {
            status: 200,
            headers: {},
            text: `<?xml version="1.0" encoding="UTF-8"?>
              <CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
                <ETag>"final-mp-etag-3"</ETag>
              </CompleteMultipartUploadResult>`,
            arrayBuffer: new ArrayBuffer(0),
            json: null,
          };
        }
        if (
          method === "DELETE" &&
          url.searchParams.get("uploadId") === "upload-123"
        ) {
          abortCalls++;
        }
        throw new Error(`Unexpected request: ${method} ${req.url}`);
      },
    });

    expect(initCalls).toBe(1);
    expect(completeCalls).toBe(1);
    expect(abortCalls).toBe(0);
    expect(Array.from(seenParts.keys()).sort()).toEqual([1, 2, 3]);
    expect(seenParts.get(1)!.byteLength).toBe(1000);
    expect(seenParts.get(2)!.byteLength).toBe(1000);
    expect(seenParts.get(3)!.byteLength).toBe(500);
    expect(completeXml).toContain("<PartNumber>1</PartNumber>");
    expect(completeXml).toContain("<PartNumber>2</PartNumber>");
    expect(completeXml).toContain("<PartNumber>3</PartNumber>");
    expect(completeXml).toContain("&quot;part-etag-1&quot;");
    expect(res.etag).toBe('"final-mp-etag-3"');
    expect(res.remoteVersion).toBe("etag:final-mp-etag-3");
  });

  it("aborts multipart upload when a part fails", async () => {
    let aborted = false;
    await expect(
      s3Provider.putObject(rule, "fail.bin", makeBuffer(2500), {
        secrets,
        multipart: { chunkSizeBytes: 1000, chunkConcurrency: 1 },
        retryDelayBaseMs: 0,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          const url = new URL(req.url);
          const method = req.method ?? "GET";
          if (method === "POST" && url.searchParams.has("uploads")) {
            return {
              status: 200,
              headers: {},
              text: `<InitiateMultipartUploadResult><UploadId>abort-me</UploadId></InitiateMultipartUploadResult>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (method === "PUT" && url.searchParams.get("partNumber") === "1") {
            return {
              status: 200,
              headers: { etag: '"p1"' },
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (method === "PUT" && url.searchParams.get("partNumber") === "2") {
            return {
              status: 403,
              headers: {},
              text: "Forbidden",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (
            method === "DELETE" &&
            url.searchParams.get("uploadId") === "abort-me"
          ) {
            aborted = true;
            return {
              status: 204,
              headers: {},
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          throw new Error(`Unexpected request: ${method} ${req.url}`);
        },
      }),
    ).rejects.toThrow("HTTP 403");
    expect(aborted).toBe(true);
  });

  it("throws and aborts when CompleteMultipartUpload returns HTTP 200 with XML <Error>", async () => {
    let aborted = false;
    await expect(
      s3Provider.putObject(rule, "err200.bin", makeBuffer(2000), {
        secrets,
        multipart: { chunkSizeBytes: 1000, chunkConcurrency: 2 },
        retryDelayBaseMs: 0,
        requestFn: async (req): Promise<RequestUrlResponse> => {
          const url = new URL(req.url);
          const method = req.method ?? "GET";
          if (method === "POST" && url.searchParams.has("uploads")) {
            return {
              status: 200,
              headers: {},
              text: `<InitiateMultipartUploadResult><UploadId>err-200</UploadId></InitiateMultipartUploadResult>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (method === "PUT" && url.searchParams.has("partNumber")) {
            return {
              status: 200,
              headers: { etag: `"p-${url.searchParams.get("partNumber")}"` },
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (
            method === "POST" &&
            url.searchParams.get("uploadId") === "err-200"
          ) {
            return {
              status: 200,
              headers: {},
              text: `<Error><Code>InternalError</Code><Message>Boom</Message></Error>`,
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          if (
            method === "DELETE" &&
            url.searchParams.get("uploadId") === "err-200"
          ) {
            aborted = true;
            return {
              status: 204,
              headers: {},
              text: "",
              arrayBuffer: new ArrayBuffer(0),
              json: null,
            };
          }
          throw new Error(`Unexpected request: ${method} ${req.url}`);
        },
      }),
    ).rejects.toThrow("InternalError: Boom");
    expect(aborted).toBe(true);
  });
});
