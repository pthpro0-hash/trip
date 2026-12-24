import { readableOnR2, removableFromR2 } from "@/lib/r2/access";
import { MAX_READ_SECONDS } from "@/lib/r2/config";
import { FULL_PATHS_ERROR, json, readPaths } from "@/lib/r2/http";
import { isR2Configured, listFolder, readUrl, removeObject } from "@/lib/r2/server";
import { createClient } from "@/lib/supabase/server";

/*
  R2 에 있는 보관본의 주소 받기 · 지우기 · 목록.

  사진 자체는 이 서버를 지나가지 않는다. 여기서는 볼 수 있는 사람인지 확인하고 주소만 준다 — 사진은 브라우저가 R2 에서 바로 받는다.
*/

/** 볼 수 있는 주소. R2 에 있고 이 사람이 볼 수 있는 것만 담는다. 나머지는 부르는 쪽이 Supabase 에 묻는다. */
export async function POST(request: Request) {
  if (!isR2Configured()) return json({ error: "R2 가 켜져 있지 않습니다" }, 503);
  const body = await readPaths(request);
  if (!body) return json({ error: FULL_PATHS_ERROR }, 400);

  const supabase = await createClient();
  if (!supabase) return json({ error: "로그인이 필요합니다" }, 401);

  // 로그인하지 않은 사람에게는 보이는 줄이 없다(trip_photos 정책). 빈 답이거나, DB 가 물음을 거절하면 502 다.
  const found = await readableOnR2(supabase, body.paths);
  if (!found) return json({ error: "사진을 확인하지 못했습니다" }, 502);

  const seconds = Math.min(Math.max(Math.trunc(Number(body.seconds)) || MAX_READ_SECONDS, 60), MAX_READ_SECONDS);
  const urls = await Promise.all(found.map(async (path) => [path, await readUrl(path, seconds)] as const));
  return json({ urls: Object.fromEntries(urls) });
}

/** 기록에서 이미 지운 사진의 보관본을 지운다. */
export async function DELETE(request: Request) {
  if (!isR2Configured()) return json({ error: "R2 가 켜져 있지 않습니다" }, 503);
  const body = await readPaths(request);
  if (!body) return json({ error: FULL_PATHS_ERROR }, 400);

  const supabase = await createClient();
  if (!supabase) return json({ error: "로그인이 필요합니다" }, 401);

  const targets = await removableFromR2(supabase, body.paths);
  if (!targets) return json({ error: "사진을 확인하지 못했습니다" }, 502);
  const results = await Promise.all(targets.map((path) => removeObject(path).catch(() => false)));
  return json({ removed: targets.filter((_, index) => results[index]) });
}

/** 내 폴더에 있는 보관본의 목록(사진 보관함 정리). */
export async function GET() {
  if (!isR2Configured()) return json({ error: "R2 가 켜져 있지 않습니다" }, 503);
  const supabase = await createClient();
  const user = supabase ? (await supabase.auth.getUser()).data.user : null;
  if (!user) return json({ error: "로그인이 필요합니다" }, 401);
  try {
    return json({ files: await listFolder(user.id) });
  } catch {
    return json({ error: "보관함을 살펴보지 못했습니다" }, 502);
  }
}
