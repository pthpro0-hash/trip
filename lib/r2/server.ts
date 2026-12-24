import { AwsClient, AwsV4Signer } from "aws4fetch";

/*
  Cloudflare R2 와 이야기하는 자리. 서버(app/api/photos)에서만 부른다 — 열쇠는 서버에만 있다.

  여기는 권한을 모른다. 누가 이 사진을 볼 수 있는지는 부르는 쪽이 DB 에 물어 확인한 뒤에 부른다.
*/

interface R2Settings {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const TIMEOUT_MS = 10_000;
/** 보관본은 이름이 무작위라 바뀌지 않는다. 브라우저가 하루 동안 가지고 있어도 된다(서명 주소의 수명과 같다). */
const CACHE_CONTROL = "private, max-age=86400";
/** 올리기 주소의 수명. 느린 망에서 한 장을 올리기에 넉넉하고, 새어 나가도 곧 죽는다. */
const UPLOAD_SECONDS = 10 * 60;

/** 설정이 하나라도 비어 있으면 null — R2 를 켜지 않은 것으로 본다. */
function settings(): R2Settings | null {
  const account = process.env.R2_ACCOUNT_ID?.trim();
  const bucket = process.env.R2_BUCKET?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  if (!account || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint: `https://${account}.r2.cloudflarestorage.com/${bucket}`, accessKeyId, secretAccessKey };
}

export const isR2Configured = (): boolean => settings() !== null;

function need(): R2Settings {
  const found = settings();
  if (!found) throw new Error("R2 설정이 없다");
  return found;
}

const objectUrl = (r2: R2Settings, path: string) => `${r2.endpoint}/${path.split("/").map(encodeURIComponent).join("/")}`;

async function signUrl(method: "GET" | "PUT", path: string, seconds: number, headers: Record<string, string> = {}): Promise<string> {
  const r2 = need();
  const url = new URL(objectUrl(r2, path));
  url.searchParams.set("X-Amz-Expires", String(seconds));
  const signed = await new AwsV4Signer({
    method,
    url: url.toString(),
    headers,
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    service: "s3",
    region: "auto",
    signQuery: true,
    // 형식과 크기까지 서명에 넣는다. 이것이 없으면 aws4fetch 는 Content-Type 과 Content-Length 를 서명에서 뺀다.
    allHeaders: true,
  }).sign();
  return signed.url.toString();
}

/** 이 사진을 볼 수 있는 주소. R2 에 묻지 않고 여기서 만든다. */
export const readUrl = (path: string, seconds: number): Promise<string> => signUrl("GET", path, seconds);

export interface UploadTicket {
  url: string;
  /** 올릴 때 그대로 붙여야 하는 머리말. 하나라도 다르면 R2 가 거절한다. */
  headers: Record<string, string>;
}

/** 이 자리에, 이 형식으로, 이 크기만큼만 한 번 올릴 수 있는 주소. 이미 있는 파일은 덮어쓰지 못한다. */
export async function uploadUrl(path: string, type: string, bytes: number): Promise<UploadTicket> {
  const headers = { "content-type": type, "cache-control": CACHE_CONTROL, "if-none-match": "*" };
  // Content-Length 는 브라우저가 스스로 붙이는 것이라 돌려주지 않는다. 서명에만 넣어 다른 크기를 막는다.
  const url = await signUrl("PUT", path, UPLOAD_SECONDS, { ...headers, "content-length": String(bytes) });
  return { url, headers };
}

function client(r2: R2Settings) {
  return new AwsClient({ accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey, service: "s3", region: "auto", retries: 2 });
}

/** 한 장을 지운다. 없는 것을 지워도 성공이다. */
export async function removeObject(path: string): Promise<boolean> {
  const r2 = need();
  const response = await client(r2).fetch(objectUrl(r2, path), { method: "DELETE", signal: AbortSignal.timeout(TIMEOUT_MS) });
  return response.ok || response.status === 404;
}

export interface R2File {
  path: string;
  bytes: number;
  /** 올린 시각(ISO). 방금 올려 아직 기록에 없는 파일을 가려내는 데 쓴다. */
  at: string;
  /** 파일 내용의 md5. 옮기기와 사본 도구(scripts)가 Supabase 의 것과 견줄 때 쓴다. */
  etag: string;
}

const pick = (xml: string, tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1] ?? "";

/** 목록 답(XML)을 읽는다. 경로는 uuid 와 .webp 뿐이라 풀어야 할 글자가 없지만, 주소 꼴로 받아 푼다(encoding-type=url). */
export function parseList(xml: string): { files: R2File[]; next: string | null } {
  if (!xml.includes("<ListBucketResult")) throw new Error("R2 목록이 아니다");
  const files = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, item]) => ({
    path: decodeURIComponent(pick(item, "Key")),
    bytes: Number(pick(item, "Size")),
    at: pick(item, "LastModified"),
    etag: pick(item, "ETag").replace(/&quot;|&#34;|"/g, ""),
  }));
  const next = pick(xml, "IsTruncated") === "true" ? pick(xml, "NextContinuationToken").replaceAll("&amp;", "&") : null;
  if (next === "") throw new Error("R2 목록이 중간에 끊겼다");
  return { files, next };
}

/** 한 사람의 폴더에 있는 보관본을 모두. */
export async function listFolder(folder: string): Promise<R2File[]> {
  const r2 = need();
  const files: R2File[] = [];
  for (let token: string | null = null; ; ) {
    const url = new URL(r2.endpoint);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("encoding-type", "url");
    url.searchParams.set("prefix", `${folder}/`);
    if (token) url.searchParams.set("continuation-token", token);
    const response = await client(r2).fetch(url.toString(), { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`R2 목록 ${response.status}`);
    const page = parseList(await response.text());
    files.push(...page.files);
    if (!page.next) return files;
    token = page.next;
  }
}
