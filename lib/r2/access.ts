import type { SupabaseClient } from "@supabase/supabase-js";
import { ownerOf } from "./path";

/*
  누가 이 보관본을 다룰 수 있나.

  R2 에는 Supabase 보관함 같은 정책이 없다. 그래서 로그인한 사람의 세션으로 DB 에 묻고, 답은 DB 에 이미 있는 규칙
  (trip_photos 정책 · family_can)이 정한다. 규칙을 여기에 한 번 더 적지 않는다.

  경로의 맨 앞 칸은 사진 주인의 id 다. 기록의 주인과 경로의 주인이 같은지 늘 함께 본다 — 기록의 경로 칸은 그 기록을 쓸 수 있는
  사람이 적는 것이라, 자기 기록에 남의 경로를 적어 넣고 남의 사진 주소를 받아 갈 수 있기 때문이다.
*/

interface PhotoRow {
  storage_path: string;
  user_id: string;
  full_at: string;
}

/** 이 사람이 볼 수 있는 사진 가운데 보관본이 R2 에 있는 것. 못 물었으면 null. */
export async function readableOnR2(supabase: SupabaseClient, paths: string[]): Promise<string[] | null> {
  const { data, error } = await supabase.from("trip_photos").select("storage_path,user_id,full_at").in("storage_path", paths);
  if (error || !data) return null;
  const asked = new Set(paths);
  const found = (data as PhotoRow[]).filter(
    (row) => row.full_at === "r2" && asked.has(row.storage_path) && ownerOf(row.storage_path) === row.user_id,
  );
  return [...new Set(found.map((row) => row.storage_path))];
}

/** 이 주인의 사진을 더하고 지울 수 있나. */
export async function canManage(supabase: SupabaseClient, owner: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("family_can", { owner, need: "full" });
  return !error && data === true;
}

/**
 * 지워도 되는 보관본. 주인의 사진을 지울 수 있는 사람이어야 하고, 아직 기록에 있는 사진은 뺀다 — 앱은 늘 기록을 먼저 지우고
 * 파일을 지우므로(deletePhoto), 기록이 남아 있으면 쓰이는 사진이다. 못 물었으면 null.
 */
export async function removableFromR2(supabase: SupabaseClient, paths: string[]): Promise<string[] | null> {
  const owners = [...new Set(paths.map(ownerOf))];
  const allowed = new Set<string>();
  for (const owner of owners) if (await canManage(supabase, owner)) allowed.add(owner);
  const mine = paths.filter((path) => allowed.has(ownerOf(path)));
  if (mine.length === 0) return [];
  const { data, error } = await supabase.from("trip_photos").select("storage_path").in("storage_path", mine);
  if (error || !data) return null;
  const inUse = new Set((data as { storage_path: string }[]).map((row) => row.storage_path));
  return mine.filter((path) => !inUse.has(path));
}
