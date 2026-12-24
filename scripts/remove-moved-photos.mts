/*
  R2 로 옮긴 큰 사진의 옛 파일을 Supabase 보관함에서 지운다. 되돌릴 수 없다 — 허락을 받고 돌린다.

  쓰는 법:  npx tsx scripts/remove-moved-photos.mts              무엇을 지울지만 본다
            npx tsx scripts/remove-moved-photos.mts --go         지운다
            npx tsx scripts/remove-moved-photos.mts --go --limit 5   다섯 장만
            --now 를 붙이면 아래 2번(24시간)만 보지 않는다. 옛 주소를 기억하는 기기에서 큰 사진이 하루쯤 흐릿할 수 있다.

  지우는 것은 큰 사진(주인/방문/파일.webp)뿐이다. 목록용·핀용 작은 판과 R2 의 파일, 사진 기록은 건드리지 않는다.
  한 장이라도 아래가 하나라도 아니면 그 사진은 지우지 않고 알린다.

    1. 기록이 'r2' 다.
    2. R2 에 올린 지 24시간이 지났다. 기기마다 받아 둔 Supabase 주소를 하루 동안 다시 쓰기 때문이다.
    3. R2 의 파일, Supabase 의 파일, 컴퓨터의 사본(backup-photos.mjs)이 모두 같은 내용이다.
    4. 지우기 바로 전에 R2 에서 통째로 다시 받은 것도 같은 내용이고, 그때도 기록이 'r2' 다.

  중간에 멈춰도 되고 다시 돌리면 남은 것만 한다. 열쇠와 함께 쓰는 부분은 photo-store.mts 에 있다.
*/
import { isFullPath, ownerOf } from "../lib/r2/path";
import type { R2File } from "../lib/r2/server";
import { ask, BUCKET, connect, filesInAppBucket, fromR2, inLanes, isSame, localCopy, mb, readArgs, readRows, readStored, retry, type Row, run, Stop, type Stored } from "./photo-store.mjs";

const SETTLE_MS = 24 * 60 * 60 * 1000;
/** 한 번에 지우는 수. 묶음마다 다시 받아 본 뒤에 지운다. 경로가 길어 이보다 많으면 DB 에 묻는 주소가 너무 길어진다(lib/r2/config 의 R2_BATCH). */
const BATCH = 50;

/** 이 사진의 옛 파일을 지우면 안 되는 까닭. 지워도 되면 null. */
async function whyKeep(row: Row, old: Stored, moved: R2File | undefined, early: boolean): Promise<string | null> {
  if (!isFullPath(row.storage_path) || ownerOf(row.storage_path) !== row.user_id) return "경로가 규칙과 다릅니다";
  if (!moved) return "R2 에 없습니다";
  if (moved.bytes !== old.size || moved.etag !== old.etag) return "R2 의 것과 내용이 다릅니다";
  const age = Date.now() - Date.parse(moved.at);
  if (!early && !(age >= SETTLE_MS)) return "R2 로 옮긴 지 24시간이 안 됐습니다";
  if (!(await localCopy(row.storage_path, old))) return "컴퓨터 사본이 없거나 내용이 다릅니다";
  return null;
}

function report(kept: Map<string, string[]>) {
  for (const [why, paths] of kept) {
    console.log(`  지우지 않음 ${paths.length}장: ${why}`);
    for (const path of paths.slice(0, 5)) console.log(`    ${path}`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const early = argv.includes("--now");
  const args = readArgs(argv.filter((arg) => arg !== "--now"));
  const supabase = connect();

  const rows = await readRows(supabase);
  const onR2 = await filesInAppBucket(rows);
  const moved = rows.filter((row) => row.full_at === "r2");
  const before = await readStored(supabase, rows.map((row) => row.storage_path));
  const old = moved.filter((row) => before.has(row.storage_path));
  console.log(`사진 ${rows.length}장 중 R2 로 옮긴 것 ${moved.length}장, 그 가운데 Supabase 에 옛 파일이 남은 것 ${old.length}장`);

  // 우리가 옮긴 사진은 이 컴퓨터가 쓰는 R2 에 늘 있다. 앱이 직접 올린 사진(Supabase 에 없는 것)이 있어야 앱도 같은 R2 를 본다는 증거가 된다.
  if (old.length > 0 && old.length === moved.length) throw new Stop("앱이 직접 R2 에 올린 사진이 없어 같은 저장소인지 알 수 없습니다. 앱에서 한 장 올린 뒤 다시 돌려 주세요.");

  const kept = new Map<string, string[]>();
  const keep = (path: string, why: string) => kept.set(why, [...(kept.get(why) ?? []), path]);
  const ready: Row[] = [];
  await inLanes(old, async (row) => {
    const why = await whyKeep(row, before.get(row.storage_path)!, onR2.get(row.storage_path), early);
    if (why) keep(row.storage_path, why);
    else ready.push(row);
  });
  const todo = ready.slice(0, args.limit);
  console.log(`이번에 지울 것 ${todo.length}장 ${mb(todo.reduce((sum, row) => sum + before.get(row.storage_path)!.size, 0))}`);
  if (!args.go) {
    report(kept);
    return console.log("보기만 했습니다. 지우려면 --go 를 붙입니다.");
  }

  const began = Date.now();
  let removed = 0;
  let bytes = 0;
  try {
    for (let start = 0; start < todo.length; start += BATCH) {
      const batch = todo.slice(start, start + BATCH).map((row) => row.storage_path);
      const same: string[] = [];
      await inLanes(batch, async (path) => {
        try {
          if (isSame((await fromR2(path)).body, before.get(path)!)) same.push(path);
          else keep(path, "R2 에서 다시 받은 것이 다릅니다");
        } catch (error) {
          if (error instanceof Stop) throw error;
          keep(path, `R2 에서 다시 받지 못했습니다(${(error as Error).message})`);
        }
      });
      if (same.length === 0) continue;
      const { data: now } = await retry("기록 다시 보기", () => ask(supabase.from("trip_photos").select("storage_path").eq("full_at", "r2").in("storage_path", same)));
      const still = new Set(now.map((row) => String(row.storage_path)));
      const sure = same.filter((path) => still.has(path));
      for (const path of same) if (!still.has(path)) keep(path, "그사이 기록이 지워지거나 바뀌었습니다");
      if (sure.length === 0) continue;
      await retry("옛 파일 지우기", () => ask(supabase.storage.from(BUCKET).remove(sure)));
      removed += sure.length;
      bytes += sure.reduce((sum, path) => sum + before.get(path)!.size, 0);
      console.log(`  ${Math.min(start + BATCH, todo.length)} / ${todo.length} (${Math.round((Date.now() - began) / 1000)}초)`);
    }
  } finally {
    console.log(`지움 ${removed}장 ${mb(bytes)}`);
    report(kept);
  }

  // 지웠다는 답을 믿지 않고 다시 살펴본다. 큰 사진만 없어졌고 작은 판은 그대로여야 한다.
  const after = await readStored(supabase, rows.map((row) => row.storage_path));
  const targets = new Set(todo.map((row) => row.storage_path));
  const left = [...targets].filter((path) => after.has(path)).length;
  const lost = [...before.keys()].filter((path) => !targets.has(path) && !after.has(path));
  console.log(`다시 살펴봄: 남은 옛 파일 ${left}장, 지우려던 것이 아닌데 없어진 파일 ${lost.length}개${lost.length > 0 ? " (그사이 앱에서 지운 사진이면 정상)" : ""}`);
  for (const path of lost.slice(0, 10)) console.log(`  없어짐: ${path}`);
  if (left > 0 || lost.length > 0) process.exitCode = 1;
}

run(main);
