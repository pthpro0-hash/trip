/*
  사진 보관함과 여행 기록을 이 컴퓨터에 복사한다. Supabase 와 R2 에서는 읽기만 한다 — 올리거나 고치거나 지우는 호출이 없다.

  큰 사진은 R2 에 있을 수 있다(lib/r2). 이름의 규칙이 같으므로 Supabase 의 것과 같은 폴더(사진/trip-photos)에 함께 둔다.
  두 곳에 다 있고 내용이 다르면 앱이 보여 주는 쪽(기록의 full_at)을 받는다.

  쓰는 법:  node scripts/backup-photos.mjs            복사
            node scripts/backup-photos.mjs --dry      무엇을 얼마나 받을지만 본다(내려받지 않는다)
            node scripts/backup-photos.mjs --out 폴더  다른 곳에 둔다(기본: 프로젝트 옆 "여행세상-사진백업")

  열쇠: 다른 사람의 사진까지 읽어야 해서 비밀 열쇠(SUPABASE_SECRET_KEY)가 필요하다. `.env.migrate.local` 에 둔다.
  Next.js 와 Vercel 은 이 이름의 파일을 읽지 않고, git 도 무시한다(.gitignore 의 .env*). 옮기기가 끝나면 열쇠를 지운다.
  R2 설정은 `.env.development.local` 에서 읽는다.

  여러 번 돌려도 된다. 이미 받아 둔 사진은 내용(md5)을 다시 견줘 같으면 건너뛰고, 새 것과 달라진 것만 받는다.
  달라진 사진의 옛 판은 지우지 않고 `예전판/` 으로 옮긴다. Supabase 에서 사라진 사진도 이 컴퓨터에서는 지우지 않는다.
*/
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { isUuid } from "../lib/r2/path.ts";
import { isR2Configured, listFolder, readUrl } from "../lib/r2/server.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PHOTOS = "trip-photos";
const PAGE = 1000;
const WORKERS = 6;
const TRIES = 4;
/** 무료 전송량은 한 기간에 5GB 다. 잘못 돌려 한 번에 다 쓰지 않도록 이보다 많으면 멈춘다. */
const MAX_BYTES = 2_000_000_000;
/** 이 표들이 안 보이면 열쇠나 권한이 잘못된 것이다. "빠진 것 0"으로 잘못 끝나지 않게 멈춘다. */
const MUST_HAVE = ["trips", "visits", "trip_photos"];

class Stop extends Error {}

function readArgs(argv) {
  const args = { dry: false, out: path.resolve(ROOT, "..", "여행세상-사진백업") };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dry") args.dry = true;
    else if (argv[i] === "--out" && argv[i + 1]) args.out = path.resolve(argv[(i += 1)]);
    else throw new Stop(`모르는 옵션입니다: ${argv[i]}`);
  }
  if (args.out === ROOT || args.out.startsWith(ROOT + path.sep)) {
    throw new Stop("사진을 프로젝트 폴더 안에 두면 git 이나 배포에 섞일 수 있습니다. 바깥 폴더를 골라 주세요.");
  }
  return args;
}

function readSettings() {
  for (const name of [".env.migrate.local", ".env.local", ".env.development.local"]) {
    const file = path.join(ROOT, name);
    if (existsSync(file)) process.loadEnvFile(file); // 이미 있는 값은 덮어쓰지 않는다
  }
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
  const key = (process.env.SUPABASE_SECRET_KEY ?? "").trim();
  if (!url) throw new Stop(".env.local 에 NEXT_PUBLIC_SUPABASE_URL 이 없습니다.");
  if (!key) throw new Stop(".env.migrate.local 의 SUPABASE_SECRET_KEY 가 비어 있습니다.");
  if (key.startsWith("sb_publishable_")) {
    throw new Stop("넣은 열쇠가 공개용(sb_publishable_)입니다. 비밀 열쇠(sb_secret_)를 넣어 주세요.");
  }
  if (!/^(sb_secret_|eyJ)[A-Za-z0-9._-]+$/.test(key)) {
    throw new Stop("열쇠 모양이 다릅니다. sb_secret_ 로 시작하는 값을 통째로 넣어 주세요.");
  }
  return { url, key };
}

const mb = (bytes) => `${(bytes / 1_000_000).toFixed(1)}MB`;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const statusOf = (error) => Number(error?.status ?? error?.statusCode ?? error?.originalError?.status ?? 0);

/** 잠깐 끊긴 것은 다시 해 보고, 막힌 것(402)과 열쇠가 틀린 것(401·403)은 바로 멈춘다. */
async function retry(label, work) {
  for (let tryNo = 1; ; tryNo += 1) {
    try {
      return await work(tryNo);
    } catch (error) {
      if (error instanceof Stop) throw error;
      const status = statusOf(error);
      if (status === 402) throw new Stop("사용이 제한됐습니다(402). 지금은 사진을 내려받을 수 없습니다.");
      if (status === 401 || status === 403) throw new Stop(`열쇠가 맞지 않거나 권한이 없습니다(${status}, ${label}).`);
      if (tryNo >= TRIES) throw new Error(`${label}: ${error?.message ?? error}`);
      await wait(500 * 2 ** (tryNo - 1));
    }
  }
}

/** Supabase 의 답은 실패해도 던지지 않고 error 칸에 담긴다. 던지게 바꿔 retry 가 보게 한다. */
async function ask(promise) {
  const { data, error, count, status } = await promise;
  if (error) throw Object.assign(new Error(error.message || `응답 ${status}`), { status: statusOf(error) || status });
  return { data, count };
}

async function inParallel(items, work) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(WORKERS, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

/** 폴더는 id 가 없다. 폴더를 만나면 그 안으로 들어간다. */
async function listBucket(supabase, bucket) {
  const files = [];
  let folders = [""];
  while (folders.length > 0) {
    const deeper = [];
    await inParallel(folders, async (prefix) => {
      for (let offset = 0; ; offset += PAGE) {
        const { data } = await retry(`${bucket}/${prefix} 목록`, () =>
          ask(supabase.storage.from(bucket).list(prefix, { limit: PAGE, offset, sortBy: { column: "name", order: "asc" } })),
        );
        for (const entry of data) {
          const name = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.id === null) deeper.push(name);
          else {
            files.push({
              bucket,
              name,
              size: Number(entry.metadata?.size ?? -1),
              etag: String(entry.metadata?.eTag ?? "").replaceAll('"', ""),
              updatedAt: entry.updated_at ?? null,
            });
          }
        }
        if (data.length < PAGE) break;
      }
    });
    folders = deeper;
  }
  return files;
}

/**
  R2 에 있는 큰 사진을 목록에 더한다. 사진 기록에 나오는 사람과 Supabase 에 폴더가 있는 사람의 폴더를 모두 본다.
  기록은 R2 라는데 R2 에 없거나 R2 설정이 없으면 멈춘다 — 빠진 채로 "모두 복사했다"고 끝나지 않게.
*/
async function addR2(supabase, files) {
  const rows = await readTable(supabase, "trip_photos", ["id"], ["id"]);
  const moved = rows.filter((row) => row.full_at === "r2");
  if (!isR2Configured()) {
    if (moved.length > 0) throw new Stop(`큰 사진 ${moved.length}장이 R2 에 있는데 R2 설정이 없습니다(.env.development.local).`);
    return { files, count: 0 };
  }
  const folders = files.filter((file) => file.bucket === PHOTOS).map((file) => file.name.split("/")[0]);
  const owners = [...new Set([...rows.map((row) => String(row.user_id)), ...folders])].filter(isUuid);
  const onR2 = [];
  for (const owner of owners) {
    for (const file of await retry("R2 목록", () => listFolder(owner))) {
      onR2.push({ bucket: PHOTOS, name: file.path, size: file.bytes, etag: file.etag, updatedAt: file.at, from: "r2" });
    }
  }
  const names = new Set(onR2.map((file) => file.name));
  const absent = moved.filter((row) => !names.has(row.storage_path)).length;
  if (absent > 0) throw new Stop(`기록에는 R2 에 있다는 사진 ${absent}장이 R2 에 없습니다. 먼저 까닭을 찾아야 합니다.`);

  const here = new Map(files.filter((file) => file.bucket === PHOTOS).map((file) => [file.name, file]));
  const shown = new Set(moved.map((row) => row.storage_path));
  const wanted = onR2.filter((file) => {
    const other = here.get(file.name);
    return !other || (shown.has(file.name) && (other.etag !== file.etag || other.size !== file.size));
  });
  const replaced = new Set(wanted.map((file) => file.name));
  return { files: [...files.filter((file) => file.bucket !== PHOTOS || !replaced.has(file.name)), ...wanted], count: onR2.length };
}

/** 파일 이름이 백업 폴더 밖을 가리키면(../) 쓰지 않는다. */
function localPath(out, file) {
  const base = path.join(out, "사진", file.bucket);
  const full = path.resolve(base, ...file.name.split("/"));
  if (!full.startsWith(base + path.sep) || /[<>:"|?*\\]|[. ](\/|$)/.test(file.name)) {
    throw new Stop(`파일 이름이 이상해 멈췄습니다: ${file.bucket}/${file.name}`);
  }
  return full;
}

async function hashFile(full) {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(full)) {
    md5.update(chunk);
    sha256.update(chunk);
    size += chunk.length;
  }
  return { size, md5: md5.digest("hex"), sha256: sha256.digest("hex") };
}

const isMd5 = (etag) => /^[0-9a-f]{32}$/.test(etag);

/** same = 내용까지 같다 · size = 크기만 같다(서버가 내용 지문을 주지 않았다) · different = 다르다 */
function compare(file, local) {
  if (local.size !== file.size) return "different";
  if (!isMd5(file.etag)) return "size";
  return local.md5 === file.etag ? "same" : "different";
}

/** 윈도는 대소문자만 다른 두 이름을 한 파일로 본다. 하나가 다른 하나를 덮기 전에 멈춘다. */
function refuseSameNames(out, files) {
  const seen = new Set();
  for (const file of files) {
    const name = localPath(out, file).toLowerCase();
    if (seen.has(name)) throw new Stop(`윈도에서 이름이 겹치는 파일이 있어 멈췄습니다: ${file.bucket}/${file.name}`);
    seen.add(name);
  }
}

/** 두 번을 한꺼번에 돌리면 서로의 파일을 옮긴다. 먼저 켠 쪽만 돌게 한다. */
async function lock(out) {
  const file = path.join(out, "복사중.lock");
  await mkdir(out, { recursive: true });
  for (let again = false; ; again = true) {
    try {
      await writeFile(file, String(process.pid), { flag: "wx" });
      return () => rm(file, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const pid = Number(await readFile(file, "utf8").catch(() => ""));
      if (again || isRunning(pid)) throw new Stop("다른 복사가 이미 돌고 있습니다. 끝난 뒤에 다시 해 주세요.");
      await rm(file, { force: true }); // 지난번에 중간에 꺼진 자국
    }
  }
}

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // 0 은 끄지 않고 있는지만 묻는다
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** 옛 기록은 지우지 않고 예전판으로 옮긴 뒤 새 것을 둔다. 내용이 같으면 그대로 둔다. */
async function saveKeepingOld(out, stamp, name, text) {
  const full = path.join(out, name);
  await mkdir(path.dirname(full), { recursive: true });
  const before = await readFile(full, "utf8").catch(() => null);
  if (before === text) return;
  await writeFile(`${full}.part`, text);
  if (before !== null) {
    const old = path.join(out, "예전판", stamp, name);
    await mkdir(path.dirname(old), { recursive: true });
    await rename(full, old);
  }
  await rename(`${full}.part`, full);
}

async function downloadSupabase(supabase, file, tryNo) {
  // 덮어쓴 사진은 중간 저장소(CDN)에 옛 판이 남아 있을 수 있어, 주소에 바뀐 시각을 붙여 새로 받는다.
  const { data } = await ask(
    supabase.storage.from(file.bucket).download(file.name, { cacheNonce: `${file.updatedAt ?? ""}-${tryNo}` }),
  );
  return Buffer.from(await data.arrayBuffer());
}

async function downloadR2(name) {
  const response = await fetch(await readUrl(name, 300), { signal: AbortSignal.timeout(120_000) });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok) throw Object.assign(new Error(`R2 응답 ${response.status}`), { status: response.status });
  return bytes;
}

async function download(supabase, file, full) {
  return retry(`${file.bucket}/${file.name}`, async (tryNo) => {
    const bytes = file.from === "r2" ? await downloadR2(file.name) : await downloadSupabase(supabase, file, tryNo);
    const got = {
      size: bytes.length,
      md5: createHash("md5").update(bytes).digest("hex"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const verdict = compare(file, got);
    if (verdict === "different") throw new Error(`받은 내용이 다릅니다(크기 ${got.size}, 기록 ${file.size})`);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(`${full}.part`, bytes);
    await rename(`${full}.part`, full);
    return { ...got, verdict };
  });
}

/** 여행 기록(표)을 JSON 으로 받는다. 표 이름과 기본 열쇠는 Supabase 가 주는 목록에서 읽는다. */
async function backupTables({ url, key }, supabase, out, stamp) {
  const spec = await retry("표 목록", async () => {
    const response = await fetch(`${url}/rest/v1/`, { headers: { apikey: key, ...(key.startsWith("eyJ") && { Authorization: `Bearer ${key}` }) } });
    if (!response.ok) throw Object.assign(new Error(`응답 ${response.status}`), { status: response.status });
    return response.json();
  });
  const definitions = spec.definitions ?? {};
  const absent = MUST_HAVE.filter((table) => !definitions[table]);
  if (absent.length > 0) throw new Stop(`꼭 있어야 할 표가 보이지 않습니다: ${absent.join(", ")}`);

  const counts = {};
  let photoPaths = [];
  for (const [table, definition] of Object.entries(definitions)) {
    const columns = Object.entries(definition.properties ?? {});
    const keys = columns.filter(([, column]) => /<pk\/>/.test(column.description ?? "")).map(([name]) => name);
    const rows = await readTable(supabase, table, keys, columns.map(([name]) => name));
    await saveKeepingOld(out, stamp, path.join("기록", `${table}.json`), JSON.stringify(rows, null, 1));
    counts[table] = rows.length;
    if (table === "trip_photos") photoPaths = rows.map((row) => String(row.storage_path));
  }
  return { counts, photoPaths, unseen: (await tablesInSql()).filter((table) => !definitions[table]) };
}

/**
  1,000줄씩 나눠 받는다. 받는 사이에 누가 기록을 더하거나 지우면 줄이 밀려 하나가 빠질 수 있다.
  장수가 도중에 바뀌었거나 같은 줄이 두 번 왔으면 그 표를 처음부터 다시 받는다.
*/
async function readTable(supabase, table, keys, columns) {
  for (let tryNo = 1; tryNo <= TRIES; tryNo += 1) {
    const rows = [];
    const counts = new Set();
    for (;;) {
      const { data, count } = await retry(`표 ${table}`, () => {
        let query = supabase.from(table).select("*", { count: "exact" });
        for (const name of keys.length > 0 ? keys : columns) query = query.order(name);
        return ask(query.range(rows.length, rows.length + PAGE - 1));
      });
      if (!Number.isInteger(count)) throw new Error(`표 ${table}: 줄 수를 알 수 없습니다.`);
      counts.add(count);
      rows.push(...data);
      if (data.length === 0 || rows.length >= count) break;
    }
    const unique = keys.length === 0 ? rows.length : new Set(rows.map((row) => JSON.stringify(keys.map((name) => row[name])))).size;
    if (counts.size === 1 && counts.has(rows.length) && unique === rows.length) return rows;
  }
  throw new Error(`표 ${table}: 받는 동안 기록이 계속 바뀝니다. 앱을 쓰지 않을 때 다시 해 주세요.`);
}

/** 프로젝트의 SQL 에 적힌 표 이름. Supabase 가 보여 주지 않는 표가 있으면 알리려고 읽는다. */
async function tablesInSql() {
  const dir = path.join(ROOT, "supabase");
  const names = new Set();
  for (const file of await readdir(dir).catch(() => [])) {
    if (!file.endsWith(".sql")) continue;
    for (const [, name] of (await readFile(path.join(dir, file), "utf8")).matchAll(/^create table if not exists public\.(\w+)/gim)) names.add(name);
  }
  return [...names];
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  const settings = readSettings();
  const supabase = createClient(settings.url, settings.key, { auth: { persistSession: false, autoRefreshToken: false } });

  const { data: buckets } = await retry("보관함 목록", () => ask(supabase.storage.listBuckets()));
  if (buckets.length === 0) throw new Stop("보관함이 하나도 보이지 않습니다. 열쇠나 주소를 확인해 주세요.");
  const stored = [];
  for (const bucket of buckets) stored.push(...(await listBucket(supabase, bucket.name)));
  if (stored.length === 0) throw new Stop("보관함에 파일이 하나도 보이지 않습니다. 열쇠나 주소를 확인해 주세요.");
  const { files, count } = await addR2(supabase, stored);
  refuseSameNames(args.out, files);
  const total = files.reduce((sum, file) => sum + Math.max(0, file.size), 0);
  console.log(`Supabase 에 있는 파일 ${stored.length}개, R2 에 있는 큰 사진 ${count}개 → 겹치는 것을 빼고 ${files.length}개, ${mb(total)}`);

  const release = args.dry ? null : await lock(args.out);
  try {
    await copyAll({ args, settings, supabase, files });
  } finally {
    await release?.();
  }
}

async function copyAll({ args, settings, supabase, files }) {
  const previous = JSON.parse(await readFile(path.join(args.out, "목록.json"), "utf8").catch(() => '{"files":[]}'));
  const recorded = new Map(previous.files.map((file) => [`${file.bucket}/${file.name}`, file]));
  /** 내용 지문이 없으면 크기만으로는 모른다. 지난번에 받은 그 판(바뀐 시각과 내용이 같음)일 때만 건너뛴다. */
  const isKnown = (file, local) => {
    const before = recorded.get(`${file.bucket}/${file.name}`);
    return Boolean(before && file.updatedAt && before.updatedAt === file.updatedAt && before.sha256 === local.sha256);
  };
  const kept = [];
  const wanted = [];
  await inParallel(files, async (file) => {
    const full = localPath(args.out, file);
    const local = existsSync(full) ? await hashFile(full) : null;
    let verdict = local ? compare(file, local) : "different";
    if (verdict === "size" && !isKnown(file, local)) verdict = "different";
    if (verdict === "different") wanted.push({ file, full, stale: Boolean(local) });
    else kept.push({ ...file, sha256: local.sha256, verdict });
  });
  const need = wanted.reduce((sum, { file }) => sum + Math.max(0, file.size), 0);
  console.log(`이미 받아 둔 것 ${kept.length}개, 새로 받을 것 ${wanted.length}개(${mb(need)})`);
  if (args.dry) return console.log("보기만 했습니다. 내려받지 않았습니다.");
  if (need > MAX_BYTES) throw new Stop(`받을 양이 ${mb(need)} 라서 멈췄습니다. 이번 기간 전송량을 먼저 확인해 주세요.`);

  const started = new Date();
  const stamp = started.toISOString().replace(/[:.]/g, "-");
  const failed = [];
  let done = 0;
  await inParallel(wanted, async ({ file, full, stale }) => {
    try {
      const incoming = `${full}.new`;
      const got = await download(supabase, file, incoming);
      if (stale) {
        const old = path.join(args.out, "예전판", stamp, file.bucket, ...file.name.split("/"));
        await mkdir(path.dirname(old), { recursive: true });
        await rename(full, old);
      }
      await rename(incoming, full);
      kept.push({ ...file, sha256: got.sha256, verdict: got.verdict });
    } catch (error) {
      if (error instanceof Stop) throw error;
      failed.push(`${file.bucket}/${file.name} — ${error.message}`);
    }
    done += 1;
    if (done % 200 === 0 || done === wanted.length) console.log(`  ${done} / ${wanted.length}`);
  });

  const { counts: tables, photoPaths, unseen } = await backupTables(settings, supabase, args.out, stamp);

  // 디스크에 실제로 있는 것만 센다. 기록에 있는 사진인데 보관본이 없는 것이 있으면 알린다.
  const have = new Set();
  for (const file of kept) {
    const info = await stat(localPath(args.out, file)).catch(() => null);
    if (info?.size === file.size) have.add(`${file.bucket}/${file.name}`);
  }
  const missing = photoPaths.filter((name) => !have.has(`${PHOTOS}/${name}`));
  const bySizeOnly = kept.filter((file) => file.verdict === "size").length;

  kept.sort((a, b) => `${a.bucket}/${a.name}`.localeCompare(`${b.bucket}/${b.name}`));
  await saveKeepingOld(
    args.out,
    stamp,
    "목록.json",
    JSON.stringify({ madeAt: started.toISOString(), tables, unseen, failed, missing, files: kept }, null, 1),
  );

  const ok = failed.length === 0 && missing.length === 0 && photoPaths.length > 0 && have.size === files.length;
  console.log(
    [
      "",
      `사진 파일: ${have.size} / ${files.length}개 (내용까지 같음 ${kept.length - bySizeOnly}, 크기만 확인 ${bySizeOnly})`,
      `여행 기록: 표 ${Object.keys(tables).length}개, ${Object.values(tables).reduce((sum, n) => sum + n, 0)}줄`,
      `기록에 있는 사진 ${photoPaths.length}장 중 큰 사진이 없는 것: ${missing.length}장`,
      ...(unseen.length > 0 ? [`  SQL 에는 있는데 보이지 않는 표: ${unseen.join(", ")}`] : []),
      ...failed.slice(0, 20).map((line) => `  받지 못함: ${line}`),
      `둔 곳: ${args.out}`,
      ok ? "모두 복사했습니다." : "빠진 것이 있습니다. 다시 돌리면 빠진 것만 받습니다.",
    ].join("\n"),
  );
  if (!ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Stop ? `멈췄습니다: ${error.message}` : `오류: ${error?.message ?? error}`);
  process.exitCode = 1;
});
