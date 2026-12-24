-- 큰 사진(보관본)이 어디에 있는지 적는 칸. Supabase → SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 된다.
--
-- 사진 한 장은 파일 셋이다. 목록용·핀용 작은 판은 늘 Supabase 보관함(trip-photos)에 있고, 무게의 대부분인 보관본만
-- Cloudflare R2 로 옮긴다(lib/r2). 이미 있는 사진은 모두 'supabase' 로 시작하므로 이 칸을 더해도 화면은 달라지지 않는다.
-- 파일을 옮기고 대조한 뒤에 그 사진의 칸만 'r2' 로 바꾼다.
--
-- Supabase 의 옛 보관본은 칸을 'r2' 로 바꾸고 적어도 하루(24시간)가 지난 뒤에 지운다. 기기마다 받아 둔 Supabase 주소를 하루
-- 동안 다시 쓰기 때문이다(lib/supabase/photos 의 signedUrls). 지울 때는 칸만 믿지 말고 R2 에 같은 파일이 있는지 하나씩 본다.
--
-- 볼 수 있는 사람은 그대로다 — 새 규칙을 만들지 않고 trip_photos 에 걸려 있는 정책(schema.sql · family.sql)을 따른다.

alter table public.trip_photos add column if not exists full_at text not null default 'supabase';

alter table public.trip_photos drop constraint if exists trip_photos_full_at_check;
alter table public.trip_photos add constraint trip_photos_full_at_check check (full_at in ('supabase', 'r2'));

-- 파일의 자리(경로와 위 칸)는 앱에서 바꾸지 못한다. 사진 줄은 "수정" 권한의 가족도 고칠 수 있는데(대표 사진 등), 그 사람이
-- 자리를 바꾸면 주인의 큰 사진이 안 보이거나, 옮기기 도구가 아직 안 옮긴 사진을 옮긴 것으로 알 수 있다. 앱은 이 두 칸을
-- 고치지 않는다. 로그인한 사람이 아닌 옮기기 도구와 이 SQL Editor 만 바꿀 수 있다.
create or replace function public.keep_photo_place()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is not null
    and (new.storage_path is distinct from old.storage_path or new.full_at is distinct from old.full_at) then
    raise exception 'photo_place: 사진 파일의 자리는 바꿀 수 없다';
  end if;
  return new;
end;
$$;

revoke all on function public.keep_photo_place() from public;

drop trigger if exists keep_photo_place on public.trip_photos;
create trigger keep_photo_place before update on public.trip_photos
  for each row execute function public.keep_photo_place();

-- 큰 사진의 주소를 줄 때마다 경로로 찾는다(lib/r2/access).
create index if not exists trip_photos_path_idx on public.trip_photos (storage_path);
