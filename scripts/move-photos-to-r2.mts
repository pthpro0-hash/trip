/*
  Supabase 에 있는 큰 사진(보관본)을 Cloudflare R2 로 복사하고, 그 사진의 기록(full_at)을 'r2' 로 바꾼다.
  Supabase 의 파일은 지우지도 고치지도 않는다 — 지우는 일은 따로 허락받아 다른 도구로 한다.

  쓰는 법:  npx tsx scripts/move-photos-to-r2.mts              무엇을 옮길지만 본다
            npx tsx scripts/move-photos-to-r2.mts --go         옮긴다
            npx tsx scripts/move-photos-to-r2.mts --go --limit 5   다섯 장만

  한 장마다: 원본을 읽고 → R2 에 올리고 → 다시 받아 내용(sha256)을 견주고 → 똑같을 때만 기록을 바꾼다.
  그래서 중간에 멈춰도 앱의 사진은 모두 보이고, 다시 돌리면 남은 것만 이어서 한다. R2 에 이미 있는 파일은 덮어쓰지 않는다.

  원본은 컴퓨터의 사본(scripts/backup-photos.mjs)을 쓴다. 지금 Supabase 에 있는 것과 내용이 다르거나 없을 때만 Supabase 에서
  받는다 — 전송량을 아끼려는 것이다. 옮긴 것은 사본 폴더의 `옮긴-목록.jsonl` 에 한 줄씩 적는다. 참고용이다 — 중간에 꺼지면
  빠질 수 있으니, 옛 파일을 지울 때는 이것이 아니라 기록(full_at)과 R2 의 실제 파일을 본다.

  옮기는 동안 앱의 "다시 줄이기"는 누르지 않는다. 누르면 Supabase 의 파일이 바뀌어 R2 의 것과 달라진다(사진은 둘 다 멀쩡하다).

  열쇠: SUPABASE_SECRET_KEY(.env.migrate.local)와 R2 설정(.env.development.local). 화면에 찍지 않는다.
*/
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isFullPath, ownerOf } from "../lib/r2/path";
import { isR2Configured, listFolder, readUrl, removeObject, uploadUrl } from "../lib/r2/server";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COPY = process.env.PHOTO_COPY_DIR ?? path.resolve(ROOT, "..", "여행세상-사진백업");
const BUCKET = "trip-photos";
const PAGE = 1000;
const LANES = 6;
const TRIES = 4;
/** 사본이 낡아 Supabase 에서 받아야 할 양이 이보다 많으면 멈춘다. 먼저 사본을 새로 맞추는 편이 낫다. */
const MAX_DOWNLOAD = 200_000_000;
/** 이만큼 실패하면 무언가 잘못된 것이다. 더 해 보지 않고 멈춘다. */
const MAX_FAILURES = 20;

class Stop extends Error {}

interface Row {
  id: string;
  user_id: string;
  storage_path: string;
  full_at: string;
}
interface Stored {
  size: number;
  /** 파일 내용의 md5. */
  etag: string;
}

const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)}MB`;
const hash = (kind: "md5" | "sha256", bytes: Buffer) => createHash(kind).update(bytes).digest("hex");
const localFile = (name: string) => path.join(COPY, "사진", BUCKET, ...name.split("/"));

/** 잠깐 끊긴 것은 다시 해 보고, 열쇠나 권한이 틀린 것(401·402·403)은 바로 멈춘다. */
async function retry<T>(label: string, work: () => Promise<T>): Promise<T> {
  for (let tryNo = 1; ; tryNo += 1) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Stop) throw error;
      const status = Number((error as { status?: number }).status ?? 0);
      if ([401, 402, 403].includes(status)) throw new Stop(`열쇠나 권한이 맞지 않거나 사용이 제한됐습니다(${status}, ${label}).`);
      if (tryNo >= TRIES) throw new Error(`${label}: ${(error as Error).message}`);
      await new Promise((done) => setTimeout(done, 500 * 2 ** (tryNo - 1)));
    }
  }
}

const failure = (message: string, status: number) => Object.assign(new Error(message), { status });

/** Supabase 의 답은 실패해도 던지지 않고 error 칸에 담긴다. */
async function ask<T>(promise: PromiseLike<{ data: T | null; error: unknown; count?: number | null; status?: number }>) {
  const { data, error, count, status } = await promise;
  if (error || data === null) {
    const { message, status: own, statusCode } = (error ?? {}) as { message?: string; status?: number; statusCode?: string };
    throw failure(message || `응답 ${status}`, Number(own ?? statusCode ?? status ?? 0));
  }
  return { data, count: count ?? null };
}

async function inLanes<T>(items: T[], work: (item: T) => Promise<void>) {
  let next = 0;
  let halted: { error: unknown } | null = null;
  await Promise.all(
    Array.from({ length: Math.min(LANES, items.length) }, async () => {
      while (next < items.length && !halted) {
        try {
          await work(items[next++]);
        } catch (error) {
          halted ??= { error }; // 한 줄이 멈추면 나머지 줄도 하던 것까지만 하고 멈춘다
        }
      }
    }),
  );
  if (halted) throw (halted as { error: unknown }).error;
}

async function readRows(supabase: SupabaseClient): Promise<Row[]> {
  const rows: Row[] = [];
  let count = 0;
  do {
    const page = await retry("사진 기록", () =>
      ask(supabase.from("trip_photos").select("id,user_id,storage_path,full_at", { count: "exact" }).order("id").range(rows.length, rows.length + PAGE - 1)),
    );
    count = page.count ?? 0;
    if (page.data.length === 0) break;
    rows.push(...(page.data as Row[]));
  } while (rows.length < count);
  if (rows.length !== count || new Set(rows.map((row) => row.id)).size !== count) {
    throw new Stop("읽는 동안 사진 기록이 바뀌었습니다. 다시 돌려 주세요.");
  }
  return rows;
}

/**
  여기서 쓰는 R2 가 앱이 보는 R2 와 같은 곳인지 본다. 설정이 이 컴퓨터와 Vercel 에 따로 있어서, 다르면 모두 잘 올라간 것처럼
  보이면서 앱에서는 큰 사진이 사라진다. 앱이 직접 올린 사진(기록이 r2)이 이 버킷에 있는지로 가린다.
*/
async function sameBucketAsApp(rows: Row[]) {
  const moved = rows.filter((row) => row.full_at === "r2");
  if (moved.length === 0) throw new Stop("앱이 R2 에 올린 사진이 없어 같은 저장소인지 알 수 없습니다. 앱에서 한 장 올린 뒤 다시 돌려 주세요.");
  const inBucket = new Set<string>();
  for (const owner of new Set(moved.map((row) => row.user_id))) {
    for (const file of await retry("R2 목록", () => listFolder(owner))) inBucket.add(file.path);
  }
  const absent = moved.filter((row) => !inBucket.has(row.storage_path)).length;
  if (absent > 0) throw new Stop(`기록에는 R2 에 있다는 사진 ${absent}장이 이 R2 에 없습니다. 앱과 다른 저장소일 수 있습니다.`);
}

/** 지금 Supabase 보관함에 있는 큰 사진의 크기와 내용 지문. */
async function readStored(supabase: SupabaseClient, names: string[]): Promise<Map<string, Stored>> {
  const stored = new Map<string, Stored>();
  const folders = [...new Set(names.map((name) => name.slice(0, name.lastIndexOf("/"))))];
  await inLanes(folders, async (folder) => {
    for (let offset = 0; ; offset += PAGE) {
      const { data } = await retry("보관함 목록", () => ask(supabase.storage.from(BUCKET).list(folder, { limit: PAGE, offset, sortBy: { column: "name", order: "asc" } })));
      for (const entry of data) {
        const etag = String(entry.metadata?.eTag ?? "").replaceAll('"', "");
        if (entry.id !== null) stored.set(`${folder}/${entry.name}`, { size: Number(entry.metadata?.size ?? -1), etag });
      }
      if (data.length < PAGE) break;
    }
  });
  return stored;
}

const isSame = (bytes: Buffer, stored: Stored) => bytes.length === stored.size && hash("md5", bytes) === stored.etag;

async function localCopy(name: string, stored: Stored): Promise<Buffer | null> {
  const file = localFile(name);
  if (!existsSync(file)) return null;
  const bytes = await readFile(file);
  return isSame(bytes, stored) ? bytes : null;
}

/** 파일 이름은 늘 .webp 지만 속은 JPEG 일 수 있다(아이폰에서 올린 것). 내용의 첫 글자들로 형식을 본다. */
function typeOf(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (bytes.toString("latin1", 1, 4) === "PNG") return "image/png";
  throw new Error("사진이 아닌 파일입니다");
}

/** R2 에 올린다. 이미 있으면(412) 덮어쓰지 않고 그대로 둔다 — 같은 것인지는 다음 단계의 대조가 가린다. */
async function put(name: string, bytes: Buffer, type: string) {
  await retry("R2 올리기", async () => {
    const { url, headers } = await uploadUrl(name, type, bytes.length);
    const response = await fetch(url, { method: "PUT", headers, body: new Uint8Array(bytes), signal: AbortSignal.timeout(120_000) });
    await response.arrayBuffer();
    if (!response.ok && response.status !== 412) throw failure(`응답 ${response.status}`, response.status);
  });
}

/** R2 에서 다시 받아 내용과 형식을 견준다. */
async function check(name: string, bytes: Buffer, type: string) {
  const got = await retry("R2 다시 받기", async () => {
    const response = await fetch(await readUrl(name, 300), { signal: AbortSignal.timeout(120_000) });
    const body = Buffer.from(await response.arrayBuffer());
    if (!response.ok) throw failure(`응답 ${response.status}`, response.status);
    return { body, type: response.headers.get("content-type") };
  });
  if (hash("sha256", got.body) !== hash("sha256", bytes)) throw new Error("R2 에 있는 파일의 내용이 다릅니다. 기록을 바꾸지 않았습니다");
  if (got.type !== type) throw new Error(`R2 에 있는 파일의 형식이 다릅니다(${got.type}). 기록을 바꾸지 않았습니다`);
}

/** 기록을 'r2' 로 바꾼다. 그사이 사용자가 지운 사진이면 방금 올린 파일도 치운다. */
async function mark(supabase: SupabaseClient, row: Row): Promise<"moved" | "gone"> {
  return retry("기록 바꾸기", async () => {
    const { data } = await ask(
      supabase.from("trip_photos").update({ full_at: "r2" }).eq("id", row.id).eq("storage_path", row.storage_path).eq("full_at", "supabase").select("id"),
    );
    if (data.length === 1) return "moved";
    // 바뀐 줄이 없다: 지워졌거나, 앞선 시도가 실은 되었는데 답만 못 받은 것이다.
    const { data: now } = await ask(supabase.from("trip_photos").select("full_at").eq("storage_path", row.storage_path));
    if (now.length === 0) {
      if (!(await removeObject(row.storage_path))) throw new Error("그사이 지워진 사진의 R2 파일을 치우지 못했습니다");
      return "gone";
    }
    if (now.every((item) => item.full_at === "r2")) return "moved";
    throw new Error("기록이 바뀌지 않았습니다");
  });
}

function readArgs(argv: string[]) {
  const args = { go: false, limit: Number.POSITIVE_INFINITY };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--go") args.go = true;
    else if (argv[i] === "--limit" && /^[1-9]\d*$/.test(argv[i + 1] ?? "")) args.limit = Number(argv[(i += 1)]);
    else throw new Stop(`모르는 옵션입니다: ${argv[i]}`);
  }
  return args;
}

function connect(): SupabaseClient {
  for (const name of [".env.migrate.local", ".env.local", ".env.development.local"]) {
    const file = path.join(ROOT, name);
    if (existsSync(file)) process.loadEnvFile(file); // 이미 있는 값은 덮어쓰지 않는다
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!url || !key) throw new Stop("Supabase 주소나 비밀 열쇠가 없습니다.");
  // 모양이 틀린 열쇠를 그대로 쓰면 오류 글에 열쇠가 섞여 나올 수 있다.
  if (!/^(sb_secret_|eyJ)[A-Za-z0-9._-]+$/.test(key)) throw new Stop("Supabase 비밀 열쇠의 모양이 다릅니다.");
  if (!isR2Configured()) throw new Stop("R2 설정이 덜 되어 있습니다(.env.development.local).");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  const supabase = connect();

  const rows = await readRows(supabase);
  const waiting = rows.filter((row) => row.full_at === "supabase");
  console.log(`사진 ${rows.length}장: 이미 R2 ${rows.length - waiting.length}장, 아직 Supabase ${waiting.length}장`);
  await sameBucketAsApp(rows);

  const failed: string[] = [];
  const good = waiting.filter((row) => {
    const ok = isFullPath(row.storage_path) && ownerOf(row.storage_path) === row.user_id;
    if (!ok) failed.push(`${row.id} — 경로가 규칙과 다릅니다`);
    return ok;
  });
  const stored = await readStored(supabase, good.map((row) => row.storage_path));
  const ready = good.filter((row) => {
    if (!stored.has(row.storage_path)) failed.push(`${row.storage_path} — Supabase 에 큰 사진이 없습니다`);
    return stored.has(row.storage_path);
  });
  const todo = ready.slice(0, args.limit);

  // 사본이 지금 것과 같은지 먼저 모두 본다. 얼마나 내려받아야 하는지 알고 시작한다.
  let download = 0;
  let fromCloud = 0;
  await inLanes(todo, async (row) => {
    const now = stored.get(row.storage_path)!;
    if (await localCopy(row.storage_path, now)) return;
    fromCloud += 1;
    download += Math.max(0, now.size);
  });
  const total = todo.reduce((sum, row) => sum + Math.max(0, stored.get(row.storage_path)!.size), 0);
  console.log(`이번에 옮길 것 ${todo.length}장 ${mb(total)} (컴퓨터 사본에서 ${todo.length - fromCloud}장, Supabase 에서 받을 것 ${fromCloud}장 ${mb(download)})`);
  for (const line of failed) console.log(`  옮길 수 없음: ${line}`);
  if (!args.go) return console.log("보기만 했습니다. 옮기려면 --go 를 붙입니다.");
  if (download > MAX_DOWNLOAD) throw new Stop("컴퓨터 사본이 낡았습니다. backup-photos.mjs 를 먼저 돌려 주세요.");

  const note = path.join(COPY, "옮긴-목록.jsonl");
  await appendFile(note, `${JSON.stringify({ started: new Date().toISOString(), photos: todo.length })}\n`).catch(() => {
    throw new Stop(`옮긴 목록을 적을 수 없습니다: ${note}`);
  });

  const began = Date.now();
  const result = { moved: 0, gone: 0, bytes: 0 };
  let done = 0;
  const before = failed.length;
  const work = async (row: Row) => {
    const name = row.storage_path;
    try {
      const now = stored.get(name)!;
      const bytes =
        (await localCopy(name, now)) ??
        (await retry("Supabase 에서 받기", async () => {
          const { data } = await ask(supabase.storage.from(BUCKET).download(name, { cacheNonce: now.etag }));
          const got = Buffer.from(await data.arrayBuffer());
          if (!isSame(got, now)) throw new Error("받은 내용이 Supabase 의 기록과 다릅니다");
          return got;
        }));
      const type = typeOf(bytes);
      await put(name, bytes, type);
      await check(name, bytes, type);
      const end = await mark(supabase, row);
      result[end] += 1;
      if (end === "moved") {
        result.bytes += bytes.length;
        const line = { path: name, bytes: bytes.length, sha256: hash("sha256", bytes), type, at: new Date().toISOString() };
        // 사진은 이미 옮겨졌다. 목록을 못 적었다고 실패로 세지 않는다.
        await appendFile(note, `${JSON.stringify(line)}\n`).catch(() => console.log(`  목록에 적지 못함: ${name}`));
      }
    } catch (error) {
      if (error instanceof Stop) throw error;
      failed.push(`${name} — ${(error as Error).message}`);
      if (failed.length - before >= MAX_FAILURES) throw new Stop(`옮기다 실패한 사진이 ${failed.length - before}장이 되어 멈췄습니다.`);
    }
    done += 1;
    if (done % 100 === 0 || done === todo.length) console.log(`  ${done} / ${todo.length} (${Math.round((Date.now() - began) / 1000)}초)`);
  };
  try {
    await inLanes(todo, work);
  } finally {
    // 중간에 멈춰도 어디까지 했는지 알린다. 하던 사진이 끝난 뒤의 수여야 맞다(inLanes 가 기다린다).
    console.log(`옮김 ${result.moved}장 ${mb(result.bytes)}, 그사이 지워진 사진 ${result.gone}장, 실패 ${failed.length}장`);
    for (const line of failed) console.log(`  실패: ${line}`);
    console.log("Supabase 의 파일은 그대로 있습니다.");
  }
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Stop ? `멈췄습니다: ${error.message}` : `오류: ${(error as Error)?.message ?? error}`);
  process.exitCode = 1;
});
