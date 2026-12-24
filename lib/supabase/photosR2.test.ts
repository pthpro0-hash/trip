// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchPhoto } from "@/lib/r2/client";
import { deletePhoto, markerPath, signedUrls, thumbPath, thumbUrls, uploadPrepared } from "./photos";
import { classifyFiles, HEAVY_BYTES, scanStorage, sweepOrphans } from "./storageSweep";

/*
  보관본이 두 곳(Supabase · R2)에 나뉘어 있을 때의 보기 · 올리기 · 지우기 · 정리.
  꺼 두면 우리 서버에 한 번도 묻지 않는다 — R2 를 붙이기 전과 똑같다.
*/

vi.mock("./postcardCleanup", () => ({ removeCopiesOfPhoto: async () => true }));

const ME = "11111111-1111-4111-8111-111111111111";
const VISIT = "44444444-4444-4444-8444-444444444444";
const file = (n: number) => `${ME}/${VISIT}/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.webp`;

const calls: { method: string; url: string; body: unknown; headers: Record<string, string> }[] = [];
let answer: (method: string, url: string, body: never) => Response | Promise<Response>;

function supabase(options: { stored?: string[]; rowFails?: boolean; rows?: string[] } = {}) {
  const state = { uploaded: [] as string[], removed: [] as string[], inserted: [] as Record<string, unknown>[] };
  const rows = options.rows ?? [];
  const query: Record<string, unknown> = {};
  const chain = () => query;
  Object.assign(query, {
    eq: chain, order: chain, delete: chain, update: chain,
    select: chain,
    range: async (from: number, to: number) => ({ data: rows.slice(from, to + 1).map((storage_path) => ({ storage_path })), error: null }),
    insert: async (row: Record<string, unknown>) => {
      state.inserted.push(row);
      return { error: options.rowFails ? { message: "x" } : null };
    },
    then: (done: (value: unknown) => void) => done({ error: null, count: rows.length }),
  });
  const client = {
    rpc: async () => ({ data: { grade: 4, limit: null, used: 0 }, error: null }),
    from: chain,
    storage: {
      from: () => ({
        createSignedUrls: async (paths: string[]) => ({
          data: paths.map((path) => (options.stored?.includes(path) ? { path, signedUrl: `supabase:${path}` } : { path, signedUrl: null })),
          error: null,
        }),
        upload: async (path: string) => {
          state.uploaded.push(path);
          return { error: null };
        },
        remove: async (paths: string[]) => {
          state.removed.push(...paths);
          return { data: paths, error: null };
        },
        list: async (prefix: string) => ({
          data: prefix === ME ? [{ name: VISIT, id: null }] : (options.stored ?? []).map((path) => ({ name: path.split("/")[2], id: "x", metadata: { size: 10 } })),
          error: null,
        }),
      }),
    },
  };
  return { client: client as unknown as SupabaseClient, state };
}

beforeEach(() => {
  calls.length = 0;
  answer = () => new Response(null, { status: 500 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ method: init.method ?? "GET", url, body, headers: (init.headers ?? {}) as Record<string, string> });
    return answer(init.method ?? "GET", url, body as never);
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const turn = (value: string) => vi.stubEnv("NEXT_PUBLIC_R2_PHOTOS", value);
const shrunk = { full: new Blob(["full"], { type: "image/jpeg" }), thumb: new Blob(["t"]), marker: new Blob(["m"]) };
const put = (client: SupabaseClient) =>
  uploadPrepared(client, ME, [{ visitId: VISIT, shotId: "s", takenAt: new Date(2026, 11, 24), lat: 1, lng: 2, isCover: false }], async () => shrunk);

describe("꺼 두었을 때", () => {
  it("보기 · 올리기 · 지우기 · 정리 모두 우리 서버에 한 번도 묻지 않는다", async () => {
    turn("");
    const { client, state } = supabase({ stored: [file(1), file(6)], rows: [file(1)] });
    expect((await signedUrls(client, [file(1)])).get(file(1))).toBe(`supabase:${file(1)}`);
    expect((await put(client)).uploaded).toBe(1);
    expect(state.uploaded).toHaveLength(3);
    expect(state.inserted[0]).not.toHaveProperty("full_at");
    expect(await deletePhoto(client, ME, { id: "p", storagePath: file(1), visitId: VISIT })).toBe(true);
    const report = await scanStorage(client, ME);
    expect(report?.orphans).toEqual([{ path: file(6), bytes: 10 }]);
    expect(await sweepOrphans(client, ME, report!.orphans)).toBe(1);
    expect(calls).toEqual([]);
  });

  it("설정에 딸려 온 줄바꿈 때문에 꺼지지는 않는다", async () => {
    turn("read\n");
    answer = () => Response.json({ urls: { [file(2)]: "r2:2" } });
    expect((await signedUrls(supabase().client, [file(2)], 120)).get(file(2))).toBe("r2:2");
  });
});

describe("보기", () => {

  it("R2 에 있는 것은 R2 주소로, 나머지는 Supabase 주소로", async () => {
    turn("read");
    answer = () => Response.json({ urls: { [file(2)]: "r2:2", [file(3)]: "r2:3" } });
    // 3번은 옮기는 중이라 두 곳에 다 있다.
    const urls = await signedUrls(supabase({ stored: [file(1), file(3)] }).client, [file(1), file(2), file(3)], 120);
    expect(Object.fromEntries(urls)).toEqual({ [file(1)]: `supabase:${file(1)}`, [file(2)]: "r2:2", [file(3)]: "r2:3" });
    expect(calls[0].body).toEqual({ paths: [file(1), file(2), file(3)], seconds: 120 });
  });

  it("작은 판은 우리 서버에 묻지 않고, 작은 판이 없을 때만 보관본을 묻는다", async () => {
    turn("read");
    answer = () => Response.json({ urls: { [file(2)]: "r2:2" } });
    const urls = await thumbUrls(supabase({ stored: [thumbPath(file(1))] }).client, [file(1), file(2)]);
    expect(Object.fromEntries(urls)).toEqual({ [file(1)]: `supabase:${thumbPath(file(1))}`, [file(2)]: "r2:2" });
    expect(calls).toHaveLength(1);
  });

  it("우리 서버가 답하지 못해도 Supabase 에 있는 것은 보인다", async () => {
    turn("read");
    const { client } = supabase({ stored: [file(1)] });
    expect((await signedUrls(client, [file(1)])).size).toBe(1);
    answer = () => Promise.reject(new TypeError("offline"));
    expect((await signedUrls(client, [file(1)])).size).toBe(1);
  });

  it("우리 서버가 느리면 기다리다 그만두고 Supabase 주소를 쓴다", async () => {
    turn("read");
    const wait = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    vi.stubGlobal("fetch", (_: string, init: RequestInit) =>
      new Promise((_done, fail) => {
        if (init.signal?.aborted) fail(new DOMException("timeout", "TimeoutError"));
      }),
    );
    expect((await signedUrls(supabase({ stored: [file(1)] }).client, [file(1)])).size).toBe(1);
    expect(wait).toHaveBeenCalledWith(8000);
    wait.mockRestore();
  });

  it("많으면 나눠 묻는다", async () => {
    turn("read");
    answer = () => Response.json({ urls: {} });
    await signedUrls(supabase().client, Array.from({ length: 120 }, (_, i) => file(i)));
    expect(calls.map((call) => (call.body as { paths: string[] }).paths.length)).toEqual([50, 50, 20]);
  });
});

describe("화면에 뜬 사진을 다시 읽기", () => {
  it("R2 의 것은 브라우저가 가진 것을 쓰지 않고 새로 받고, Supabase 의 것은 예전 그대로 받는다", async () => {
    const seen: unknown[][] = [];
    vi.stubGlobal("fetch", async (...args: unknown[]) => {
      seen.push(args);
      return new Response("x");
    });
    await fetchPhoto("https://acc.r2.cloudflarestorage.com/photos/a.webp?X-Amz-Signature=1");
    await fetchPhoto("https://p.supabase.co/storage/v1/object/sign/trip-photos/a.webp?token=1");
    expect(seen).toEqual([
      ["https://acc.r2.cloudflarestorage.com/photos/a.webp?X-Amz-Signature=1", { cache: "reload" }],
      ["https://p.supabase.co/storage/v1/object/sign/trip-photos/a.webp?token=1"],
    ]);
  });
});

describe("올리기", () => {
  const ticket = () => Response.json({ path: file(9), url: "https://r2.test/9", headers: { "content-type": "image/jpeg", "if-none-match": "*" } });

  it("보관본은 R2 로, 작은 판은 그 이름을 따라 Supabase 로 가고, 기록에 R2 라고 적는다", async () => {
    turn("write");
    answer = (method) => (method === "POST" ? ticket() : new Response(null, { status: 200 }));
    const { client, state } = supabase();
    expect((await put(client)).uploaded).toBe(1);
    expect(calls[0].body).toEqual({ visitId: VISIT, type: "image/jpeg", bytes: 4 });
    expect(calls[1]).toMatchObject({ method: "PUT", url: "https://r2.test/9", headers: { "content-type": "image/jpeg", "if-none-match": "*" } });
    expect(state.uploaded).toEqual([thumbPath(file(9)), markerPath(file(9))]);
    expect(state.inserted[0]).toMatchObject({ storage_path: file(9), full_at: "r2", user_id: ME });
  });

  it("읽기만 켰거나 서버가 안 받는다고 하면 Supabase 로 가고, 기록에 새 칸을 적지 않는다", async () => {
    for (const mode of ["read", "write"]) {
      turn(mode);
      answer = () => new Response(null, { status: 503 });
      const { client, state } = supabase();
      expect((await put(client)).uploaded).toBe(1);
      expect(state.uploaded).toHaveLength(3);
      expect(state.inserted[0]).not.toHaveProperty("full_at");
    }
  });

  it("R2 에 못 올렸으면 실패다 — Supabase 를 조용히 채우지 않는다", async () => {
    turn("write");
    answer = (method) => (method === "POST" ? ticket() : new Response(null, { status: 403 }));
    const { client, state } = supabase();
    expect((await put(client)).failedIndexes).toEqual([0]);
    expect(state).toEqual({ uploaded: [], removed: [], inserted: [] });
    answer = () => new Response(null, { status: 409 });
    expect((await put(client)).overLimit).toBe(1);
  });

  it("기록에 못 적으면 두 곳에 올린 것을 모두 치운다", async () => {
    turn("write");
    answer = (method) => (method === "POST" ? ticket() : method === "PUT" ? new Response(null) : Response.json({ removed: [file(9)] }));
    const { client, state } = supabase({ rowFails: true });
    expect((await put(client)).failed).toBe(1);
    expect(state.removed).toEqual([file(9), thumbPath(file(9)), markerPath(file(9))]);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", body: { paths: [file(9)] } });
  });
});

describe("지우기와 정리", () => {
  it("사진을 지우면 두 곳에서 모두 지운다", async () => {
    turn("read");
    answer = () => Response.json({ removed: [file(1)] });
    const { client, state } = supabase();
    expect(await deletePhoto(client, ME, { id: "p", storagePath: file(1), visitId: VISIT })).toBe(true);
    expect(state.removed).toHaveLength(4);
    expect(calls).toMatchObject([{ method: "DELETE", url: "/api/photos/full", body: { paths: [file(1)] } }]);
  });

  it("R2 에 있는 사진은 다시 줄일 무거운 사진으로 잡지 않는다", () => {
    const heavy = HEAVY_BYTES + 1;
    const report = classifyFiles(
      [{ path: file(1), bytes: heavy }, { path: file(2), bytes: heavy, onR2: true }, { path: file(3), bytes: heavy }, { path: file(3), bytes: heavy, onR2: true }],
      [file(1), file(2), file(3)],
    );
    expect(report.heavy.map((item) => item.path)).toEqual([file(1)]);
    expect(report.orphans).toEqual([]);
  });

  it("두 곳을 함께 살피고, 방금 올린 R2 파일은 주인이 없어 보여도 둔다", async () => {
    turn("read");
    const old = "2020-01-01T00:00:00.000Z";
    answer = () =>
      Response.json({ files: [{ path: file(1), bytes: 600, at: old }, { path: file(7), bytes: 700, at: old }, { path: file(8), bytes: 800, at: new Date().toISOString() }] });
    const { client } = supabase({ rows: [file(1)], stored: [thumbPath(file(1)), file(6)] });
    const report = await scanStorage(client, ME);
    expect(report?.used.full).toEqual({ count: 1, bytes: 600 });
    expect(report?.orphans).toEqual([{ path: file(6), bytes: 10 }, { path: file(7), bytes: 700, onR2: true }]);
  });

  it("R2 목록을 못 받으면 살펴보지 못한 것이다", async () => {
    turn("read");
    expect(await scanStorage(supabase({ rows: [file(1)] }).client, ME)).toBeNull();
  });

  it("쓰지 않는 파일은 있는 곳에서 지우고, 실제로 지운 수를 센다", async () => {
    turn("read");
    answer = () => Response.json({ removed: [file(7)] });
    const { client, state } = supabase();
    const steps: number[][] = [];
    const removed = await sweepOrphans(
      client,
      ME,
      [{ path: file(6), bytes: 1 }, { path: file(7), bytes: 1, onR2: true }, { path: file(8), bytes: 1, onR2: true }, { path: "other/x.webp", bytes: 1 }],
      (done, total) => steps.push([done, total]),
    );
    expect(removed).toBe(2);
    expect(state.removed).toEqual([file(6)]);
    expect(calls[0].body).toEqual({ paths: [file(7), file(8)] });
    expect(steps).toEqual([[1, 3], [3, 3]]);
  });
});
