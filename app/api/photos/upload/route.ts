import { roomLeft } from "@/lib/grade";
import { canManage } from "@/lib/r2/access";
import { FULL_TYPES, MAX_FULL_BYTES, r2Writes } from "@/lib/r2/config";
import { json } from "@/lib/r2/http";
import { isUuid } from "@/lib/r2/path";
import { isR2Configured, uploadUrl } from "@/lib/r2/server";
import { fetchQuota } from "@/lib/supabase/grade";
import { createClient } from "@/lib/supabase/server";

/*
  보관본 한 장을 R2 에 올릴 주소를 준다.

  파일 이름과 폴더는 여기서 정한다 — 부르는 쪽이 정하면 남의 폴더에 쓸 수 있다. 어느 방문의 사진인지만 받고, 그 방문의 주인을
  DB 에서 읽어 이 사람이 주인의 여행에 사진을 더할 수 있는지 본다(가족 full). 주소는 그 형식·그 크기로만, 10분 안에만 쓸 수 있다.
*/
export async function POST(request: Request) {
  if (!r2Writes() || !isR2Configured()) return json({ error: "R2 로 올리지 않습니다" }, 503);

  const body = (await request.json().catch(() => null)) as { visitId?: unknown; type?: unknown; bytes?: unknown } | null;
  const { visitId, type, bytes } = body ?? {};
  if (!isUuid(visitId)) return json({ error: "어느 방문의 사진인지 알 수 없습니다" }, 400);
  if (typeof type !== "string" || !FULL_TYPES.includes(type)) return json({ error: "올릴 수 없는 형식입니다" }, 400);
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_FULL_BYTES) {
    return json({ error: "올릴 수 없는 크기입니다" }, 400);
  }

  const supabase = await createClient();
  if (!supabase) return json({ error: "로그인이 필요합니다" }, 401);

  const { data: visit, error } = await supabase.from("visits").select("user_id").eq("id", visitId).maybeSingle();
  if (error) return json({ error: "방문을 확인하지 못했습니다" }, 502);
  const owner = visit ? String((visit as { user_id: string }).user_id) : null;
  if (!owner) return json({ error: "이 여행에 사진을 더할 수 없습니다" }, 403);

  // 한도를 마지막으로 막는 것은 DB 다(trip_photos_quota). 여기서는 어차피 거절될 사진을 올리느라 자리를 쓰지 않게 먼저 본다.
  const [allowed, quota] = await Promise.all([canManage(supabase, owner), fetchQuota(supabase, owner)]);
  if (!allowed) return json({ error: "이 여행에 사진을 더할 수 없습니다" }, 403);
  const room = quota ? roomLeft(quota) : null;
  if (room !== null && room <= 0) return json({ error: "보관 한도를 넘었습니다" }, 409);

  const path = `${owner}/${visitId}/${crypto.randomUUID()}.webp`;
  return json({ path, ...(await uploadUrl(path, type, bytes)) });
}
