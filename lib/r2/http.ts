import { R2_BATCH } from "./config";
import { isFullPath } from "./path";

/** 사진 주소는 사람마다 다르다. 중간 어디에도 남기지 않는다. */
export const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export const FULL_PATHS_ERROR = `사진 경로를 1개에서 ${R2_BATCH}개까지 보내야 합니다`;

/** 몸통에서 경로 목록을 읽는다. 하나라도 보관본의 경로가 아니면 통째로 거절한다. */
export async function readPaths(request: Request): Promise<{ paths: string[]; seconds?: unknown } | null> {
  const body = (await request.json().catch(() => null)) as { paths?: unknown; seconds?: unknown } | null;
  const paths = body?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > R2_BATCH || !paths.every(isFullPath)) return null;
  return { paths: [...new Set(paths)], seconds: body?.seconds };
}
