import type { SupabaseClient } from "@supabase/supabase-js";
import { dayKey } from "@/lib/photo/grouping";
import type { Trip } from "@/lib/photo/types";
import { BUCKET, legacyThumbPath, markerPath, thumbPath } from "./photos";
import { removeCopiesOfTrip } from "./postcardCleanup";
import { fetchOwnTripShare, revokeTripShare } from "./tripShares";
import { readAll } from "./readAll";

/** 저장할 때 방문마다 붙여 둔 장소 정보. */
export interface VisitPlace {
  title: string;
  spotId: string | null;
  dong: string | null;
}

export interface SavedTrip {
  id: string;
  /** 사용자가 지었거나 장소에서 지어진 제목. 없으면 날짜로 보여준다. */
  title: string | null;
  startedOn: string;
  endedOn: string;
  companions: string | null;
  note: string | null;
  /** 대표 사진의 보관함 경로. 사진을 올리지 않았으면 null. */
  coverPath: string | null;
  visits: {
    /** 방문 id. 그 자리에서 찍은 사진을 찾아오는 열쇠다. */
    id: string;
    placeName: string;
    spotId: string | null;
    /** 행정동. 장소 이름을 몰라도 "강릉시"로 찾을 수 있게 한다. */
    dong: string | null;
    lat: number;
    lng: number;
    startedAt: string;
    photoCount: number;
  }[];
}

/*
  EXIF 시각은 타임존이 없는 벽시계 값이다. toISOString() 을 쓰면 UTC 로
  바뀌어 오전 사진이 전날로 밀린다. 표의 칸도 timestamp(타임존 없음)이라,
  읽은 그대로의 글자를 보낸다.
*/
function wallClock(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export interface DateRange {
  start: string;
  end: string;
}

/** 이미 저장한 여행들의 기간. 같은 사진을 두 번 넣는 일이 잦다. */
export async function fetchSavedRanges(
  supabase: SupabaseClient,
  userId: string,
): Promise<DateRange[]> {
  const { data, error } = await supabase
    .from("trips")
    .select("started_on,ended_on")
    .eq("user_id", userId);

  if (error || !data) return [];
  return data.map((row) => ({ start: row.started_on as string, end: row.ended_on as string }));
}

export function tripRange(trip: Trip): DateRange {
  const days = [...new Set(trip.shots.map((shot) => dayKey(shot.takenAt)))].sort();
  return { start: days[0], end: days.at(-1)! };
}

/**
 * 이미 저장한 여행과 날짜가 겹치는가.
 *
 * 기간이 똑같을 때만 걸러내면, 1박 2일로 저장해 둔 여행의 첫날 사진만
 * 다시 넣었을 때 새 여행으로 들어간다. 하루라도 겹치면 같은 여행으로 본다.
 * 날짜가 YYYY-MM-DD 라 글자 비교로 충분하다.
 */
export function overlapsSaved(range: DateRange, saved: DateRange[]): boolean {
  return saved.some((other) => range.start <= other.end && range.end >= other.start);
}

/**
 * 여행 하나를 저장한다.
 *
 * 여행을 먼저 만들고 방문을 넣는다. 방문 저장이 실패하면 껍데기만 남은
 * 여행이 생기므로, 그때는 방금 만든 여행을 되돌린다.
 */
export async function saveTrip(
  supabase: SupabaseClient,
  userId: string,
  trip: Trip,
  places: VisitPlace[],
  companions: string,
  title: string,
): Promise<{ ok: boolean; id?: string; visitIds?: string[] }> {
  const days = [...new Set(trip.shots.map((shot) => dayKey(shot.takenAt)))].sort();

  const { data: created, error: tripError } = await supabase
    .from("trips")
    .insert({
      user_id: userId,
      started_on: days[0],
      ended_on: days.at(-1),
      title: title.trim() || null,
      companions: companions.trim() || null,
    })
    .select("id")
    .single();

  if (tripError || !created) return { ok: false };

  const rows = trip.visits.map((visit, index) => ({
    trip_id: created.id,
    user_id: userId,
    position: index,
    place_name: places[index]?.title ?? "알 수 없는 곳",
    spot_id: places[index]?.spotId ?? null,
    lat: visit.shots[0].lat,
    lng: visit.shots[0].lng,
    dong: places[index]?.dong ?? null,
    started_at: wallClock(visit.shots[0].takenAt),
    ended_at: wallClock(visit.shots.at(-1)!.takenAt),
    photo_count: visit.shots.length,
  }));

  // 사진을 어느 방문에 붙일지 알아야 하므로 만들어진 id 를 돌려받는다.
  const { data: insertedVisits, error: visitError } = await supabase
    .from("visits")
    .insert(rows)
    .select("id,position");

  if (visitError || !insertedVisits) {
    // 껍데기만 남은 여행을 남기지 않는다.
    await supabase.from("trips").delete().eq("id", created.id);
    return { ok: false };
  }

  const visitIds = insertedVisits
    .slice()
    .sort((a, b) => (a.position as number) - (b.position as number))
    .map((visit) => visit.id as string);

  return { ok: true, id: created.id, visitIds };
}

/**
 * 여행 하나를 지운다. 딸린 방문과 사진도 함께 사라진다
 * (스키마의 on delete cascade).
 *
 * RLS 가 이미 남의 기록을 막지만, user_id 조건을 한 번 더 건다.
 * 지우는 일에는 한 겹 더 있는 편이 낫다.
 */
export async function deleteTrip(
  supabase: SupabaseClient,
  userId: string,
  tripId: string,
): Promise<boolean> {
  /*
    사진 파일도 함께 지운다. 예전에는 기록만 지워져 파일이 보관함에
    그대로 남았다 — 보이지 않는 채로 자리를 차지했다.

    기록을 먼저 지우고 파일을 지운다(deletePhoto 와 같은 차례). 파일을
    못 지우면 쓰지 않는 파일이 남을 뿐이고, 그것은 보관함 정리가 치운다.
  */
  /*
    링크로 보여 주던 여행이면 링크부터 끊는다. 링크의 사진은 공개 보관함에
    있고, 여행을 지우면 링크 줄도 함께 사라져 주인임을 밝힐 길이 없어진다 —
    그러면 그 사진이 주소를 아는 사람에게 영영 보인다. 링크를 못 끊었거나
    있는지 확인하지 못했으면 여행도 지우지 않는다.
  */
  const share = await fetchOwnTripShare(supabase, userId, tripId);
  if (share === "failed") return false;
  if (share && !(await revokeTripShare(supabase, share))) return false;

  /*
    이 여행으로 보낸 엽서의 사진 복사본도 먼저 치운다. 엽서 줄은 여행 줄과 함께 지워지는데(on delete
    cascade), 줄이 먼저 사라지면 엽서 보관함의 사진이 주인 없이 공개로 남는다. 못 치웠으면 여행도
    지우지 않는다.
  */
  if (!(await removeCopiesOfTrip(supabase, tripId))) return false;

  const { data: shots } = await supabase
    .from("trip_photos")
    .select("storage_path,visits!inner(trip_id)")
    .eq("user_id", userId)
    .eq("visits.trip_id", tripId);

  const { error } = await supabase
    .from("trips")
    .delete()
    .eq("id", tripId)
    .eq("user_id", userId);
  if (error) return false;

  const paths = (shots ?? []).map((row) => String(row.storage_path));
  const files = paths.flatMap((path) => [path, thumbPath(path), markerPath(path), legacyThumbPath(path)]);
  for (let start = 0; start < files.length; start += 100) {
    await supabase.storage.from(BUCKET).remove(files.slice(start, start + 100));
  }
  return true;
}

export interface TripStats {
  trips: number;
  /** 올해(이 기기 시각) 떠난 여행 수. */
  thisYear: number;
}

/** 내 정보의 숫자 칸 — 여행 수와 올해 떠난 여행 수. 떠난 날만 읽어 가볍다. 못 읽으면 null. */
export async function fetchTripStats(
  supabase: SupabaseClient,
  userId: string,
  now: Date = new Date(),
): Promise<TripStats | null> {
  try {
    const { data, error } = await supabase.from("trips").select("started_on").eq("user_id", userId);
    if (error || !data) return null;
    const year = `${now.getFullYear()}-`;
    return {
      trips: data.length,
      thisYear: data.filter((row) => String((row as { started_on: string }).started_on).startsWith(year)).length,
    };
  } catch {
    return null;
  }
}

/** 저장해 둔 여행을 최근 순으로. */
export async function fetchTrips(
  supabase: SupabaseClient,
  userId: string,
): Promise<SavedTrip[] | null> {
  /*
    여행과 대표 사진을 한꺼번에 묻는다 — 예전에는 여행을 받은 뒤에 대표 사진을 물어 왕복이 두 번이었다(Supabase 가 멀어 한 번에
    0.2초 남짓). 대표 사진만 따로 가져오는 것은, 방문에 딸린 사진을 통째로 끌어오면 수백 줄이 딸려 오는데 목록에서 쓰는 것은
    여행마다 한 장뿐이기 때문이다.
  */
  const [{ data, error }, covers] = await Promise.all([
    supabase
      .from("trips")
      .select(
        "id,title,started_on,ended_on,companions,note,visits(id,place_name,spot_id,dong,lat,lng,started_at,photo_count,position)",
      )
      .eq("user_id", userId)
      .order("started_on", { ascending: false }),
    readAll<Record<string, unknown>>((from, to) =>
      supabase
        .from("trip_photos")
        .select("storage_path, visits!inner(trip_id)")
        .eq("user_id", userId)
        .eq("is_cover", true)
        .order("id", { ascending: true })
        .range(from, to),
    ),
  ]);

  if (error || !data) return null;

  const coverByTrip = new Map<string, string>();
  for (const cover of covers ?? []) {
    const visit = cover.visits as unknown as { trip_id: string } | { trip_id: string }[];
    const tripId = Array.isArray(visit) ? visit[0]?.trip_id : visit?.trip_id;
    if (tripId) coverByTrip.set(tripId, cover.storage_path as string);
  }

  return data.map((row) => ({
    id: row.id as string,
    title: row.title as string | null,
    coverPath: coverByTrip.get(row.id as string) ?? null,
    startedOn: row.started_on as string,
    endedOn: row.ended_on as string,
    companions: row.companions as string | null,
    note: row.note as string | null,
    visits: ((row.visits ?? []) as Record<string, unknown>[])
      .slice()
      .sort((a, b) => (a.position as number) - (b.position as number))
      .map((visit) => ({
        id: visit.id as string,
        placeName: visit.place_name as string,
        spotId: visit.spot_id as string | null,
        dong: visit.dong as string | null,
        lat: visit.lat as number,
        lng: visit.lng as number,
        startedAt: visit.started_at as string,
        photoCount: visit.photo_count as number,
      })),
  }));
}

/** 기록해 둔 여행 수. 묻지 못하면 null — 모르는 것을 0 으로 치지 않는다. */
export async function countTrips(supabase: SupabaseClient, userId: string): Promise<number | null> {
  try {
    const { count, error } = await supabase
      .from("trips")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId);
    return error ? null : (count ?? 0);
  } catch {
    return null;
  }
}
