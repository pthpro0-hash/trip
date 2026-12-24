// @vitest-environment node
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isR2Configured, listFolder, parseList, readUrl, removeObject, uploadUrl } from "./server";

const PATH = "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.webp";
const SECRET = "test-secret";

beforeEach(() => {
  vi.stubEnv("R2_ACCOUNT_ID", "acc");
  vi.stubEnv("R2_BUCKET", "photos");
  vi.stubEnv("R2_ACCESS_KEY_ID", "AKID");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** 받는 쪽(R2)이 하는 셈을 라이브러리 없이 따로 한다. 서명이 어긋나면 사진이 하나도 안 보인다. */
function expectedSignature(method: string, address: string, headers: Record<string, string>): string {
  const url = new URL(address);
  const enc = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = [...url.searchParams]
    .filter(([key]) => key !== "X-Amz-Signature")
    .map(([key, value]) => `${enc(key)}=${enc(value)}`)
    .sort()
    .join("&");
  const all: Record<string, string> = { ...headers, host: url.host };
  const names = url.searchParams.get("X-Amz-SignedHeaders")!.split(";");
  const canonical = [method, url.pathname, query, ...names.map((name) => `${name}:${all[name]}`), "", names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
  const date = url.searchParams.get("X-Amz-Date")!;
  const scope = `${date.slice(0, 8)}/auto/s3/aws4_request`;
  const text = ["AWS4-HMAC-SHA256", date, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  let key: Buffer = Buffer.from(`AWS4${SECRET}`);
  for (const part of scope.split("/")) key = createHmac("sha256", key).update(part).digest();
  return createHmac("sha256", key).update(text).digest("hex");
}

describe("R2 주소", () => {
  it("설정이 하나라도 비면 켜지지 않은 것이다", () => {
    expect(isR2Configured()).toBe(true);
    vi.stubEnv("R2_SECRET_ACCESS_KEY", " ");
    expect(isR2Configured()).toBe(false);
  });

  it("보는 주소는 그 사진 하나를 정한 시간만 연다", async () => {
    const address = await readUrl(PATH, 120);
    const url = new URL(address);
    expect(url.origin + url.pathname).toBe(`https://acc.r2.cloudflarestorage.com/photos/${PATH}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("120");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(expectedSignature("GET", address, {}));
    expect(address).not.toContain(SECRET);
  });

  it("올리는 주소는 형식·크기·덮어쓰기 금지까지 서명에 묶는다", async () => {
    const { url, headers } = await uploadUrl(PATH, "image/webp", 1234);
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("cache-control;content-length;content-type;host;if-none-match");
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("600");
    expect(new URL(url).searchParams.get("X-Amz-Signature")).toBe(expectedSignature("PUT", url, { ...headers, "content-length": "1234" }));
    expect(headers).toEqual({ "content-type": "image/webp", "cache-control": "private, max-age=86400", "if-none-match": "*" });
  });
});

describe("R2 목록과 지우기", () => {
  const page = (keys: string[], next?: string) =>
    `<?xml version="1.0"?><ListBucketResult><Name>photos</Name>${keys
      .map((key) => `<Contents><Key>${encodeURIComponent(key)}</Key><Size>10</Size><LastModified>2026-12-24T00:00:00.000Z</LastModified><ETag>&quot;0123456789abcdef0123456789abcdef&quot;</ETag></Contents>`)
      .join("")}<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`;

  it("여러 쪽이면 끝까지 받는다", async () => {
    const asked: URL[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      asked.push(new URL(request.url));
      return new Response(asked.length === 1 ? page(["u/a.webp"], "t&amp;1") : page(["u/b.webp"]));
    });
    expect(await listFolder("u")).toEqual([
      { path: "u/a.webp", bytes: 10, at: "2026-12-24T00:00:00.000Z", etag: "0123456789abcdef0123456789abcdef" },
      { path: "u/b.webp", bytes: 10, at: "2026-12-24T00:00:00.000Z", etag: "0123456789abcdef0123456789abcdef" },
    ]);
    expect(asked.map((url) => url.searchParams.get("prefix"))).toEqual(["u/", "u/"]);
    expect(asked[1].searchParams.get("continuation-token")).toBe("t&1");
  });

  it("거절당했거나 목록이 아니면 던진다 — 빈 보관함으로 여기지 않는다", async () => {
    vi.stubGlobal("fetch", async () => new Response("<Error/>", { status: 403 }));
    await expect(listFolder("u")).rejects.toThrow("403");
    expect(() => parseList("<html>점검 중</html>")).toThrow();
    expect(() => parseList("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>")).toThrow();
  });

  it("없는 파일을 지우는 것도 성공이고, 거절은 실패다", async () => {
    for (const [status, ok] of [[204, true], [404, true], [403, false]] as const) {
      vi.stubGlobal("fetch", async () => new Response(null, { status }));
      expect(await removeObject(PATH)).toBe(ok);
    }
  });
});
