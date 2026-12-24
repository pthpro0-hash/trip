import { R2_BATCH } from "./config";
import { isFullPath } from "./path";

/*
  화면 쪽에서 우리 서버(app/api/photos)에 R2 일을 부탁하는 자리. 열쇠는 서버에만 있고, 여기서는 받은 주소로 사진만 주고받는다.
*/

/** 주소를 기다리는 가장 긴 시간. 우리 서버가 느리다고 Supabase 에서 이미 받은 주소까지 붙들려 있지 않게 한다. */
const ASK_TIMEOUT_MS = 8000;

const send = (url: string, method: "POST" | "DELETE", body: unknown, signal?: AbortSignal) =>
  fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });

function* batches(paths: string[]) {
  for (let start = 0; start < paths.length; start += R2_BATCH) yield paths.slice(start, start + R2_BATCH);
}

/** R2 에 있는 보관본의 주소. 작은 판은 묻지 않는다(늘 Supabase 에 있다). R2 에 없거나 못 물은 것은 담기지 않는다. 던지지 않는다. */
export async function askR2Urls(paths: string[], seconds: number): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  for (const batch of batches(paths.filter(isFullPath))) {
    try {
      const response = await send("/api/photos/full", "POST", { paths: batch, seconds }, AbortSignal.timeout?.(ASK_TIMEOUT_MS));
      if (!response.ok) continue;
      const { urls: found } = (await response.json()) as { urls: Record<string, string> };
      for (const [path, url] of Object.entries(found)) urls.set(path, url);
    } catch {
      // 못 물었으면 Supabase 의 주소만 쓴다. 거기에도 없으면 화면은 작은 판을 보인다.
    }
  }
  return urls;
}

/**
 * 화면에 떠 있을 수도 있는 사진을 코드로 다시 읽는다(공유 · 엽서 · 스케치 그림에 담으려고).
 *
 * R2 는 그림(<img>)으로 받은 답에 CORS 허락을 붙이지 않고, 브라우저는 그 답을 가지고 있다가 fetch 에도 내밀어 스스로 막는다
 * (크롬에서 확인). 그래서 R2 의 것은 새로 받는다. Supabase 는 늘 허락을 붙이므로 가진 것을 그대로 쓴다.
 */
export function fetchPhoto(url: string): Promise<Response> {
  return url.includes(".r2.cloudflarestorage.com/") ? fetch(url, { cache: "reload" }) : fetch(url);
}

/** 보관본을 지운다. 지운 수를 돌려준다. 못 지운 것은 주인 없는 파일로 남아 사진 보관함 정리에서 치울 수 있다. */
export async function removeFromR2(paths: string[]): Promise<number> {
  let removed = 0;
  for (const batch of batches(paths.filter(isFullPath))) {
    try {
      const response = await send("/api/photos/full", "DELETE", { paths: batch });
      if (response.ok) removed += ((await response.json()) as { removed: string[] }).removed.length;
    } catch {
      // 다음 묶음은 그대로 해 본다.
    }
  }
  return removed;
}

export type R2Upload = { kind: "stored"; path: string } | { kind: "off" } | { kind: "overLimit" } | { kind: "failed" };

/** 보관본 한 장을 R2 에 올린다. off 는 서버가 R2 로 받지 않는다는 뜻 — 그때는 예전처럼 Supabase 에 올린다. */
export async function uploadToR2(visitId: string, blob: Blob, type: string): Promise<R2Upload> {
  const asked = await send("/api/photos/upload", "POST", { visitId, type, bytes: blob.size });
  if (asked.status === 503) return { kind: "off" };
  if (asked.status === 409) return { kind: "overLimit" };
  if (!asked.ok) return { kind: "failed" };
  const { path, url, headers } = (await asked.json()) as { path: string; url: string; headers: Record<string, string> };
  const put = await fetch(url, { method: "PUT", headers, body: blob });
  return put.ok ? { kind: "stored", path } : { kind: "failed" };
}

export interface R2Listed {
  path: string;
  bytes: number;
  at: string;
}

/** 내 폴더에 있는 보관본. 못 받으면 던진다 — 모르는 채로 정리하지 않게. */
export async function listR2(): Promise<R2Listed[]> {
  const response = await fetch("/api/photos/full");
  if (!response.ok) throw new Error("r2 list failed");
  return ((await response.json()) as { files: R2Listed[] }).files;
}
