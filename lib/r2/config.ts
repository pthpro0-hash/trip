/*
  큰 사진(보관본)을 Cloudflare R2 에 두는 일의 스위치.

  - 비어 있음 : R2 를 쓰지 않는다. 묻지도 않으므로 R2 를 붙이기 전과 똑같이 움직인다.
  - "read"   : R2 에 있는 보관본을 보고 지운다. 새로 올리는 것은 Supabase 로 간다.
  - "write"  : 새로 올리는 보관본도 R2 로 간다.

  R2 로 옮긴 사진이 한 장이라도 있으면 비우지 않는다 — 그 사진은 크게 볼 때 작은 판만 보이고, 지워도 R2 에 남는다.
  새로 올리기만 멈추려면 "read" 로 돌린다. NEXT_PUBLIC_ 값은 빌드할 때 굳으므로 바꾸면 다시 배포해야 한다.
*/
// 설정 화면에 붙여넣다 딸려 온 줄바꿈 때문에 조용히 꺼지지 않게 다듬는다.
const mode = () => process.env.NEXT_PUBLIC_R2_PHOTOS?.trim();

export const r2Reads = (): boolean => mode() === "read" || mode() === "write";

export const r2Writes = (): boolean => mode() === "write";

/** 한 번에 묻거나 지우는 사진 수의 상한. 경로가 115자라 이보다 많으면 DB 에 묻는 주소가 너무 길어진다. */
export const R2_BATCH = 50;

/** 볼 수 있는 주소의 가장 긴 수명. Supabase 의 서명 주소(lib/supabase/photos 의 SIGNED_URL_SECONDS)와 같은 하루다. */
export const MAX_READ_SECONDS = 24 * 60 * 60;

/** 보관본 한 장의 상한. 보관본은 600KB 안팎으로 굽는다(lib/photo/resize 의 FULL_BUDGET). 사진이 아닌 것을 막는 넉넉한 선이다. */
export const MAX_FULL_BYTES = 5 * 1024 * 1024;

export const FULL_TYPES = ["image/webp", "image/jpeg", "image/png"];
