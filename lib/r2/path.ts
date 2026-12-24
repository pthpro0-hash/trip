/*
  보관본의 경로. 주인/방문/파일.webp — 셋 다 uuid 다.

  화면과 서버가 같은 규칙을 쓴다. 작은 판(.t960.webp 등)이나 다른 곳을 가리키는 글자는 보관본이 아니다.
*/
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const FULL_PATH = new RegExp(`^${UUID}/${UUID}/${UUID}\\.webp$`);
const ONE_UUID = new RegExp(`^${UUID}$`);

export const isUuid = (value: unknown): value is string => typeof value === "string" && ONE_UUID.test(value);
export const isFullPath = (value: unknown): value is string => typeof value === "string" && FULL_PATH.test(value);
/** 경로의 맨 앞 칸 — 사진 주인의 id. */
export const ownerOf = (path: string): string => path.split("/")[0];
