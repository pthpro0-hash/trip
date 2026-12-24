// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as full from "./full/route";
import * as upload from "./upload/route";

/*
  R2 에는 Supabase 같은 정책이 없어 이 두 문이 유일한 문지기다. 누구에게 무엇을 주고 무엇을 막는지 못 박는다.
  DB 의 정책(누가 어느 줄을 보나)은 여기서 흉내 내고, 진짜 정책은 SQL 쪽에서 본다.
*/

const ME = "11111111-1111-4111-8111-111111111111";
const FAMILY = "22222222-2222-4222-8222-222222222222";
const STRANGER = "33333333-3333-4333-8333-333333333333";
const VISIT = "44444444-4444-4444-8444-444444444444";
const file = (owner: string, n: number) => `${owner}/${VISIT}/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.webp`;

interface Row extends Record<string, string> {
  storage_path: string;
  user_id: string;
  full_at: string;
}
const db = {
  me: ME as string | null,
  /** 이 사람에게 보이는 사진 줄(정책이 거른 뒤). */
  rows: [] as Row[],
  /** 이 사람에게 보이는 방문 → 주인. */
  visits: {} as Record<string, string>,
  /** family_can(주인, 'full') 이 참인 주인들. */
  full: [] as string[],
  /** 주인마다의 보관 한도. 적지 않은 사람은 무제한. */
  quota: {} as Record<string, { grade: number; limit: number; used: number }>,
  broken: false,
};

/** 진짜 DB 처럼 군다 — 없는 표나 칸을 물으면 오류고, 물은 칸만 돌려준다. */
function lookUp(table: string, columns: string, where: string, values: string[]) {
  const tables: Record<string, { columns: string[]; rows: Record<string, string>[] }> = {
    trip_photos: { columns: ["id", "user_id", "visit_id", "storage_path", "full_at"], rows: db.rows },
    visits: { columns: ["id", "user_id", "trip_id"], rows: Object.entries(db.visits).map(([id, user_id]) => ({ id, user_id, trip_id: "trip" })) },
  };
  const wanted = columns.split(",");
  const found = tables[table];
  if (db.broken || !found || ![...wanted, where].every((name) => found.columns.includes(name))) return { data: null, error: { message: "x" } };
  const data = found.rows
    .filter((row) => values.includes(row[where]))
    .map((row) => Object.fromEntries(wanted.map((name) => [name, row[name]])));
  return { data, error: null };
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: db.me ? { id: db.me } : null } }) },
    rpc: async (name: string, args: { owner: string; need?: string }) =>
      name === "photo_quota"
        ? { data: db.quota[args.owner] ?? { grade: 1, limit: null, used: 0 }, error: null }
        : { data: args.need === "full" && db.full.includes(args.owner), error: null },
    from: (table: string) => ({
      select: (columns: string) => ({
        in: async (where: string, values: string[]) => lookUp(table, columns, where, values),
        eq: (where: string, value: string) => ({
          maybeSingle: async () => {
            const { data, error } = lookUp(table, columns, where, [value]);
            return { data: data?.[0] ?? null, error };
          },
        }),
      }),
    }),
  }),
}));

const r2 = vi.fn<(request: Request) => Promise<Response>>();
const ask = (body: unknown, method = "POST") => new Request("https://x.test/api", { method, body: JSON.stringify(body) });

beforeEach(() => {
  Object.assign(db, { me: ME, rows: [], visits: {}, full: [], quota: {}, broken: false });
  for (const [key, value] of Object.entries({ R2_ACCOUNT_ID: "acc", R2_BUCKET: "photos", R2_ACCESS_KEY_ID: "AK", R2_SECRET_ACCESS_KEY: "SK", NEXT_PUBLIC_R2_PHOTOS: "write" })) vi.stubEnv(key, value);
  r2.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", r2);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("보관본 주소 받기", () => {
  const urlsOf = async (paths: unknown) => (await (await full.POST(ask({ paths }))).json()).urls as Record<string, string>;

  it("볼 수 있고 R2 에 있는 것만 준다", async () => {
    db.rows = [
      { storage_path: file(ME, 1), user_id: ME, full_at: "r2" },
      { storage_path: file(ME, 2), user_id: ME, full_at: "supabase" },
      { storage_path: file(FAMILY, 3), user_id: FAMILY, full_at: "r2" },
    ];
    const urls = await urlsOf([file(ME, 1), file(ME, 2), file(FAMILY, 3), file(STRANGER, 4)]);
    expect(Object.keys(urls)).toEqual([file(ME, 1), file(FAMILY, 3)]);
    expect(urls[file(ME, 1)]).toContain("X-Amz-Signature=");
  });

  it("내 기록에 남의 경로를 적어 넣어도 남의 사진은 안 준다", async () => {
    db.rows = [{ storage_path: file(STRANGER, 1), user_id: ME, full_at: "r2" }];
    expect(await urlsOf([file(STRANGER, 1)])).toEqual({});
  });

  it("보관본 경로가 아니면 거절한다", async () => {
    const bad = [`${ME}/../${STRANGER}/a.webp`, `${ME}/${VISIT}/a.webp`, file(ME, 1).replace(".webp", ".t960.webp"), `/${file(ME, 1)}`, `${file(ME, 1)}\n`, 7];
    for (const path of bad) expect((await full.POST(ask({ paths: [path] }))).status).toBe(400);
    expect((await full.POST(ask({ paths: [] }))).status).toBe(400);
    expect((await full.POST(ask({ paths: Array.from({ length: 51 }, (_, i) => file(ME, i)) }))).status).toBe(400);
    expect((await full.POST(new Request("https://x.test", { method: "POST", body: "{" }))).status).toBe(400);
  });

  it("수명은 하루를 넘지 못하고, 답은 어디에도 남지 않는다", async () => {
    db.rows = [{ storage_path: file(ME, 1), user_id: ME, full_at: "r2" }];
    const life = async (seconds: unknown) => {
      const response = await full.POST(ask({ paths: [file(ME, 1)], seconds }));
      expect(response.headers.get("cache-control")).toBe("no-store");
      return new URL((await response.json()).urls[file(ME, 1)]).searchParams.get("X-Amz-Expires");
    };
    expect(await life(120)).toBe("120");
    expect(await life(9_999_999)).toBe("86400");
    expect(await life("x")).toBe("86400");
    expect(await life(-5)).toBe("60");
  });

  it("DB 에 못 물으면 주지 않고, R2 설정이 없으면 503", async () => {
    db.broken = true;
    expect((await full.POST(ask({ paths: [file(ME, 1)] }))).status).toBe(502);
    vi.stubEnv("R2_BUCKET", "");
    expect((await full.POST(ask({ paths: [file(ME, 1)] }))).status).toBe(503);
  });
});

describe("보관본 지우기", () => {
  const removedOf = async (paths: string[]) => (await (await full.DELETE(ask({ paths }, "DELETE"))).json()).removed;

  it("지울 수 있는 주인의 것이고 기록에 없는 것만 지운다", async () => {
    db.full = [ME, FAMILY];
    db.rows = [{ storage_path: file(ME, 1), user_id: ME, full_at: "r2" }];
    expect(await removedOf([file(ME, 1), file(ME, 2), file(FAMILY, 3), file(STRANGER, 4)])).toEqual([file(ME, 2), file(FAMILY, 3)]);
    // 나란히 지우므로 R2 에 닿는 차례는 정해져 있지 않다.
    expect(r2.mock.calls.map(([request]) => `${request.method} ${new URL(request.url).pathname}`).sort()).toEqual([
      `DELETE /photos/${file(ME, 2)}`,
      `DELETE /photos/${file(FAMILY, 3)}`,
    ]);
  });

  it("기록을 확인하지 못했으면 아무것도 지우지 않는다", async () => {
    db.full = [ME];
    db.broken = true;
    expect((await full.DELETE(ask({ paths: [file(ME, 1)] }, "DELETE"))).status).toBe(502);
    expect(r2).not.toHaveBeenCalled();
  });

  it("R2 가 거절한 것은 지웠다고 하지 않는다", async () => {
    db.full = [ME];
    r2.mockImplementation(async (request) => new Response(null, { status: request.url.includes("000000000001") ? 403 : 204 }));
    expect(await removedOf([file(ME, 1), file(ME, 2)])).toEqual([file(ME, 2)]);
  });
});

describe("보관본 목록", () => {
  it("로그인한 사람의 폴더만 본다", async () => {
    r2.mockImplementation(async () => new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"));
    expect(await (await full.GET()).json()).toEqual({ files: [] });
    expect(new URL(r2.mock.calls[0][0].url).searchParams.get("prefix")).toBe(`${ME}/`);
    db.me = null;
    expect((await full.GET()).status).toBe(401);
  });

  it("R2 가 답하지 않으면 빈 목록이 아니라 오류다", async () => {
    r2.mockImplementation(async () => new Response(null, { status: 403 }));
    expect((await full.GET()).status).toBe(502);
  });
});

describe("올릴 주소 받기", () => {
  const good = { visitId: VISIT, type: "image/webp", bytes: 500_000 };

  it("폴더와 이름은 서버가 방문의 주인으로 정한다", async () => {
    db.visits = { [VISIT]: FAMILY };
    db.full = [FAMILY];
    const { path, url, headers } = await (await upload.POST(ask({ ...good, path: file(STRANGER, 1) }))).json();
    expect(path).toMatch(new RegExp(`^${FAMILY}/${VISIT}/[0-9a-f-]{36}\\.webp$`));
    expect(new URL(url).pathname).toBe(`/photos/${path}`);
    expect(headers["if-none-match"]).toBe("*");
  });

  it("보기만 할 수 있거나 안 보이는 여행에는 못 올린다", async () => {
    db.visits = { [VISIT]: FAMILY };
    expect((await upload.POST(ask(good))).status).toBe(403);
    db.visits = {};
    db.full = [FAMILY];
    expect((await upload.POST(ask(good))).status).toBe(403);
  });

  it("올리는 사람이 아니라 여행 주인의 보관 한도를 본다", async () => {
    db.visits = { [VISIT]: FAMILY };
    db.full = [FAMILY];
    db.quota = { [FAMILY]: { grade: 4, limit: 500, used: 500 } };
    expect((await upload.POST(ask(good))).status).toBe(409);
    db.quota = { [ME]: { grade: 4, limit: 500, used: 500 }, [FAMILY]: { grade: 4, limit: 500, used: 499 } };
    expect((await upload.POST(ask(good))).status).toBe(200);
  });

  it("사진이 아니거나 너무 큰 것은 받지 않는다", async () => {
    db.visits = { [VISIT]: ME };
    db.full = [ME];
    for (const wrong of [{ type: "text/html" }, { type: "image/svg+xml" }, { bytes: 0 }, { bytes: 6 * 1024 * 1024 }, { bytes: "5" }, { bytes: 1.5 }, { visitId: "x" }]) {
      expect((await upload.POST(ask({ ...good, ...wrong }))).status).toBe(400);
    }
  });

  it("읽기만 켜 두었으면 503 — 화면은 예전처럼 Supabase 에 올린다", async () => {
    vi.stubEnv("NEXT_PUBLIC_R2_PHOTOS", "read");
    expect((await upload.POST(ask(good))).status).toBe(503);
  });
});
