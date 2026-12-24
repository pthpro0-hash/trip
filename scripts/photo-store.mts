/*
  큰 사진을 옮기고(move-photos-to-r2.mts) 옛 파일을 지우는(remove-moved-photos.mts) 도구가 함께 쓰는 것.
  열쇠: SUPABASE_SECRET_KEY(.env.migrate.local)와 R2 설정(.env.development.local). 화면에 찍지 않는다.
*/
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isR2Configured, listFolder, readUrl, type R2File } from "../lib/r2/server";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const COPY = process.env.PHOTO_COPY_DIR ?? path.resolve(ROOT, "..", "여행세상-사진백업");
export const BUCKET = "trip-photos";
const PAGE = 1000;
const LANES = 6;
const TRIES = 4;

export class Stop extends Error {}

export interface Row {
  id: string;
  user_id: string;
  storage_path: string;
  full_at: string;
}
export interface Stored {
  size: number;
  /** 파일 내용의 md5. */
  etag: string;
}

export const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)}MB`;
export const hash = (kind: "md5" | "sha256", bytes: Buffer) => createHash(kind).update(bytes).digest("hex");
const localFile = (name: string) => path.join(COPY, "사진", BUCKET, ...name.split("/"));

/** 잠깐 끊긴 것은 다시 해 보고, 열쇠나 권한이 틀린 것(401·402·403)은 바로 멈춘다. */
export async function retry<T>(label: string, work: () => Promise<T>): Promise<T> {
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

export const failure = (message: string, status: number) => Object.assign(new Error(message), { status });

/** Supabase 의 답은 실패해도 던지지 않고 error 칸에 담긴다. */
export async function ask<T>(promise: PromiseLike<{ data: T | null; error: unknown; count?: number | null; status?: number }>) {
  const { data, error, count, status } = await promise;
  if (error || data === null) {
    const { message, status: own, statusCode } = (error ?? {}) as { message?: string; status?: number; statusCode?: string };
    throw failure(message || `응답 ${status}`, Number(own ?? statusCode ?? status ?? 0));
  }
  return { data, count: count ?? null };
}

export async function inLanes<T>(items: T[], work: (item: T) => Promise<void>) {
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

export async function readRows(supabase: SupabaseClient): Promise<Row[]> {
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
  보이면서 앱에서는 큰 사진이 사라진다. 앱이 직접 올린 사진(기록이 r2)이 이 버킷에 있는지로 가린다. R2 에 있는 파일을 돌려준다.
*/
export async function filesInAppBucket(rows: Row[]): Promise<Map<string, R2File>> {
  const moved = rows.filter((row) => row.full_at === "r2");
  if (moved.length === 0) throw new Stop("앱이 R2 에 올린 사진이 없어 같은 저장소인지 알 수 없습니다. 앱에서 한 장 올린 뒤 다시 돌려 주세요.");
  const inBucket = new Map<string, R2File>();
  for (const owner of new Set(moved.map((row) => row.user_id))) {
    for (const file of await retry("R2 목록", () => listFolder(owner))) inBucket.set(file.path, file);
  }
  const absent = moved.filter((row) => !inBucket.has(row.storage_path)).length;
  if (absent > 0) throw new Stop(`기록에는 R2 에 있다는 사진 ${absent}장이 이 R2 에 없습니다. 앱과 다른 저장소일 수 있습니다.`);
  return inBucket;
}

/** 지금 Supabase 보관함에 있는 큰 사진의 크기와 내용 지문. */
export async function readStored(supabase: SupabaseClient, names: string[]): Promise<Map<string, Stored>> {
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

export const isSame = (bytes: Buffer, stored: Stored) => bytes.length === stored.size && hash("md5", bytes) === stored.etag;

export async function localCopy(name: string, stored: Stored): Promise<Buffer | null> {
  const file = localFile(name);
  if (!existsSync(file)) return null;
  const bytes = await readFile(file);
  return isSame(bytes, stored) ? bytes : null;
}

/** R2 에 있는 파일을 통째로 받는다. */
export async function fromR2(name: string): Promise<{ body: Buffer; type: string | null }> {
  return retry("R2 다시 받기", async () => {
    const response = await fetch(await readUrl(name, 300), { signal: AbortSignal.timeout(120_000) });
    const body = Buffer.from(await response.arrayBuffer());
    if (!response.ok) throw failure(`응답 ${response.status}`, response.status);
    return { body, type: response.headers.get("content-type") };
  });
}

export function readArgs(argv: string[]) {
  const args = { go: false, limit: Number.POSITIVE_INFINITY };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--go") args.go = true;
    else if (argv[i] === "--limit" && /^[1-9]\d*$/.test(argv[i + 1] ?? "")) args.limit = Number(argv[(i += 1)]);
    else throw new Stop(`모르는 옵션입니다: ${argv[i]}`);
  }
  return args;
}

export function connect(): SupabaseClient {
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

/** 도구를 돌린다. 멈춘 까닭을 알리고, 끝까지 못 했으면 실패로 끝낸다. */
export function run(main: () => Promise<void>) {
  main().catch((error) => {
    console.error(error instanceof Stop ? `멈췄습니다: ${error.message}` : `오류: ${(error as Error)?.message ?? error}`);
    process.exitCode = 1;
  });
}
