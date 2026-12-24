"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { accountOf, type Account } from "@/lib/account";
import { signOutAndReload } from "@/lib/signOut";
import { getBrowserClient } from "@/lib/supabase/client";
import { currentUser } from "@/lib/supabase/lazy";
import { fetchMailboxes } from "@/lib/supabase/mailbox";
import { mailboxPath } from "@/lib/mailbox";
import { countPendingSuggestions, isAdmin } from "@/lib/supabase/spotSuggestions";
import { fetchUnreadHeartCount, fetchUnreadReplyCount } from "@/lib/supabase/postcards";
import { fetchGradeRequests, fetchQuota } from "@/lib/supabase/grade";
import { fetchTripStats } from "@/lib/supabase/trips";
import { PolicyNotice } from "@/components/legal/PolicyNotice";
import { PhotoQuota } from "./PhotoQuota";

/*
  내 정보 — 흩어져 있던 것들이 한 곳에 모인 메뉴.

  예전에는 위 띠의 이름을 눌러야 '가족 공유'가 열렸고, 가족 사진첩은 그 맨 아래 링크로만 갈 수 있었다.
  폰에서는 이름이 접혀 사진만 남아 그것이 메뉴인지도 알기 어려웠다. 이제 폰의 하단 탭 맨 끝과 위 띠의
  이름·사진이 모두 여기로 온다. 로그아웃도 여기 있다(폰의 위 띠가 빠듯해서).

  가족 사진첩은 줄이 둘이다. '가족 사진첩'은 관리 화면(설정·보낸 엽서·링크), 그 아래 사진첩마다 한 줄은 그 사진첩 안(묶음)으로
  바로 들어가는 길이다. 예전에는 관리 화면 → '부모님 화면 보기'를 거쳐야 묶음이 보여 찾지 못했다.

  로그인하지 않았으면 로그인이 필요한 길은 내지 않고, 안내(도움말·처리방침·약관)만 남긴다.
*/

/** 내 정보에 줄을 낼 사진첩 하나. */
export interface ShelfLink {
  id: string;
  name: string;
  token: string;
}

/** 내 기록 숫자 세 칸. 못 읽은 칸은 null — "—"로 둔다. */
export interface MyStats {
  trips: number | null;
  photos: number | null;
  thisYear: number | null;
}

/*
  줄마다 붙는 작은 색 아이콘. 글을 읽지 않아도 무엇인지 알아보게 한다. 색은 갈래를 가른다 — 가족(초록·분홍), 관리(주황), 안내(회색).
  아이콘 묶음(라이브러리)을 들이지 않으려고 몇 개만 직접 그린다.
*/
type Tone = "teal" | "pink" | "amber" | "gray" | "blue";

const TONE: Record<Tone, string> = {
  teal: "bg-[#E1F5EE] text-[#0F6E56] dark:bg-[#0b3a2f] dark:text-[#9FE1CB]",
  pink: "bg-[#FBEAF0] text-[#993556] dark:bg-[#3d1424] dark:text-[#F4C0D1]",
  amber: "bg-[#FAEEDA] text-[#854F0B] dark:bg-[#3a2606] dark:text-[#FAC775]",
  gray: "bg-bg-subtle text-text-muted",
  blue: "bg-accent-soft text-accent",
};

const PATHS = {
  users: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5" />
      <path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.3c1.7.6 2.7 2.2 3 4.7" />
    </>
  ),
  album: (
    <>
      <rect x="4" y="4.5" width="16" height="15" rx="3" />
      <path d="M12 15.8s-3.4-2-3.4-4.2a1.9 1.9 0 0 1 3.4-1.1 1.9 1.9 0 0 1 3.4 1.1c0 2.2-3.4 4.2-3.4 4.2z" />
    </>
  ),
  book: (
    <>
      <path d="M5 5.5A1.5 1.5 0 0 1 6.5 4H19v14H6.5A1.5 1.5 0 0 0 5 19.5z" />
      <path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19" />
    </>
  ),
  member: (
    <>
      <circle cx="12" cy="8" r="3.4" />
      <path d="M5.5 20c.7-3.5 3.3-5.5 6.5-5.5s5.8 2 6.5 5.5" />
    </>
  ),
  pin: (
    <>
      <path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11z" />
      <circle cx="12" cy="10" r="2.4" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.6a2.5 2.5 0 0 1 4.8.8c0 1.7-2.4 2.1-2.4 3.6" />
      <circle cx="12" cy="17" r="0.6" fill="currentColor" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3.5l7 2.7v5.3c0 4.4-3 7.9-7 9-4-1.1-7-4.6-7-9V6.2z" />
      <path d="M9 12l2.2 2.2L15.5 10" />
    </>
  ),
  doc: (
    <>
      <path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20z" />
      <path d="M13.5 3.5V8H18M9.5 12.5h5M9.5 16h5" />
    </>
  ),
} as const;

type IconName = keyof typeof PATHS;

function RowIcon({ name, tone }: { name: IconName; tone: Tone }) {
  return (
    <span aria-hidden="true" className={`grid h-9 w-9 shrink-0 place-items-center rounded-[10px] ${TONE[tone]}`}>
      <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {PATHS[name]}
      </svg>
    </span>
  );
}

function Row({
  href,
  title,
  hint,
  badge,
  nested,
  icon,
  tone,
}: {
  href: string;
  title: string;
  hint: string;
  badge?: string;
  /** 위 줄의 한 갈래 — 안으로 조금 들여 쓴다. */
  nested?: boolean;
  icon: IconName;
  tone: Tone;
}) {
  return (
    <Link
      href={href}
      className={`flex min-h-[60px] items-center gap-3 py-3 pr-4 transition hover:bg-bg-subtle ${nested ? "pl-9" : "pl-4"}`}
    >
      <RowIcon name={icon} tone={tone} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={`${nested ? "text-[15px]" : "text-[16px]"} font-semibold text-text`}>{title}</span>
        <span className="text-[13px] leading-snug text-text-muted">{hint}</span>
      </span>
      {badge && <span className="shrink-0 rounded-full bg-[#d70015] px-2.5 py-0.5 text-[12px] font-bold text-white">{badge}</span>}
      <span aria-hidden="true" className="shrink-0 text-[18px] text-text-faint">
        ›
      </span>
    </Link>
  );
}

/** 이름 붙은 묶음. 줄들은 흰 카드 한 장에 가는 선으로 나뉘어 담긴다(아이폰 설정처럼). */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="px-1 text-[13px] font-semibold text-text-faint">{title}</h2>
      <div className="flex flex-col divide-y divide-line overflow-hidden rounded-2xl bg-surface ring-1 ring-line">{children}</div>
    </section>
  );
}

const GUIDE = (
  <Group title="안내">
    <Row href="/help" title="도움말" hint="쓰는 법과 자주 묻는 것" icon="help" tone="gray" />
    <Row href="/privacy" title="개인정보처리방침" hint="무엇을 모으고 어떻게 지키는지" icon="shield" tone="gray" />
    <Row href="/terms" title="이용약관" hint="서비스를 쓰는 약속" icon="doc" tone="gray" />
  </Group>
);

/** 어떤 계정으로 들어왔는지. 모르는 곳이면 적지 않는다. */
const PROVIDER: Record<string, string> = { kakao: "카카오", google: "Google" };

/** 프로필 카드 — 사진(없으면 이름 첫 글자), 이름, 어떤 계정으로 들어왔는지. */
function Profile({ account }: { account: Account }) {
  const via = account.provider ? PROVIDER[account.provider] : undefined;
  return (
    <section aria-label="내 계정" className="flex items-center gap-3.5 rounded-2xl bg-surface p-4 ring-1 ring-line">
      {account.avatar ? (
        // 다른 서비스의 프로필 사진이라 도메인을 미리 알 수 없다. next/image 를 쓰려면 도메인을 등록해야 해서 그냥 img 로 둔다.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={account.avatar} alt="" className="h-14 w-14 shrink-0 rounded-full object-cover" />
      ) : (
        <span aria-hidden="true" className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-accent-soft text-[20px] font-bold text-accent">
          {Array.from(account.name)[0] ?? "?"}
        </span>
      )}
      <div className="min-w-0">
        <p className="truncate text-[18px] font-bold tracking-tight text-text">{account.name}</p>
        {via && <p className="text-[13px] text-text-muted">{via}로 로그인</p>}
      </div>
    </section>
  );
}

/** 내 기록 숫자 세 칸 — 여행 · 보관한 사진 · 올해 여행. 아직 모르면 "—". */
function Stats({ stats }: { stats: MyStats }) {
  const cells: [string, number | null][] = [
    ["여행", stats.trips],
    ["사진", stats.photos],
    ["올해 여행", stats.thisYear],
  ];
  return (
    <dl aria-label="내 기록" className="grid grid-cols-3 gap-2">
      {cells.map(([label, value]) => (
        <div key={label} className="flex flex-col-reverse items-center gap-0.5 rounded-2xl bg-surface px-2 py-3 ring-1 ring-line">
          <dt className="text-[12px] text-text-muted">{label}</dt>
          <dd className="text-[20px] font-bold tracking-tight text-text">{value === null ? "—" : value.toLocaleString("ko-KR")}</dd>
        </div>
      ))}
    </dl>
  );
}

export type MyInfoState = Account | "loading" | "login";

/** 그리기만 한다. 누구인지·새 소식이 몇 개인지는 MyInfo 가 알아 와서 넘긴다. */
export function MyInfoView({
  state,
  unread,
  shelves = [],
  waiting = null,
  requests = 0,
  storage = null,
  stats = null,
  signingOut,
  onSignOut,
}: {
  /** 내 기록 숫자(여행 · 사진 · 올해 여행). 로그인했을 때만. 아직 모르면 null — 칸에 "—". */
  stats?: MyStats | null;
  state: MyInfoState;
  /** 관리자일 때 검토 전인 등업 신청 수. */
  requests?: number;
  /** 사진 보관 칸(보관 한도·사용량·등업 신청). 로그인했을 때만 MyInfo 가 넣는다. */
  storage?: ReactNode;
  unread: number;
  /** 관리자일 때 검토 전인 빠진 곳 추천 수(관리자가 아니면 null — 관리 줄을 내지 않는다). */
  waiting?: number | null;
  /** 들어가 볼 수 있는 내 사진첩들(닫은 것·남의 것은 빠진다). 못 읽었으면 빈 목록. */
  shelves?: ShelfLink[];
  signingOut: boolean;
  onSignOut: () => void;
}) {
  // 아직 모를 때는 로그인 단추를 내지 않는다. 로그인했는데 단추가 잠깐 스쳤다가 바뀌면 눌러 버리는 사람이 생긴다.
  if (state === "loading") {
    return (
      <main className="mx-auto max-w-xl px-5 pb-20 pt-8">
        <p className="text-[15px] text-text-muted">불러오는 중…</p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex max-w-xl flex-col gap-6 px-5 pb-20 pt-8">
      <header className="flex items-center gap-3">
        <h1 className="min-w-0 flex-1 text-[28px] font-bold tracking-tight text-text">내 정보</h1>
        {/* 로그아웃은 맨 위 이름 옆에 둔다 — 아래 끝에 있으면 사진 보관·가족·안내를 다 지나야 보였다. */}
        {state !== "login" && (
          <button
            type="button"
            onClick={onSignOut}
            disabled={signingOut}
            className="shrink-0 rounded-full bg-surface px-4 py-2 text-[14px] font-medium text-text-muted ring-1 ring-line transition hover:bg-bg-subtle hover:text-text disabled:opacity-60"
          >
            로그아웃
          </button>
        )}
      </header>

      <PolicyNotice />

      {state === "login" ? (
        <section className="flex flex-col items-start gap-3 rounded-2xl bg-accent-soft p-4">
          <p className="text-[15px] leading-relaxed text-text">로그인하면 가족 공유·가족 사진첩을 쓸 수 있어요.</p>
          <Link
            href="/login?next=/me"
            className="rounded-full bg-accent px-5 py-2.5 text-[15px] font-medium text-on-accent transition hover:bg-accent-hover"
          >
            로그인하기
          </Link>
        </section>
      ) : (
        <>
          {/* 위에서부터: 누구인지 → 내 기록 숫자 → 사진 보관 → 메뉴 묶음. */}
          <div className="flex flex-col gap-2.5">
            <Profile account={state} />
            <Stats stats={stats ?? { trips: null, photos: null, thisYear: null }} />
          </div>
          {storage}
          <Group title="가족">
            <Row href="/family" title="가족 공유" hint="가족을 초대해 내 여행을 함께 봐요" icon="users" tone="teal" />
            <Row
              href="/mailboxes"
              title="가족 사진첩"
              hint="부모님께 엽서 보내기 — 앱도 로그인도 필요 없어요"
              badge={unread > 0 ? `새 소식 ${unread}` : undefined}
              icon="album"
              tone="pink"
            />
            {shelves.map((shelf) => (
              // 미리보기 방식으로 들어간다 — 열어 본 표시·답장·하트는 부모님께 가지 않고, 안 열어 본 엽서도 묶음에 모여 보인다.
              <Row
                key={shelf.id}
                nested
                href={mailboxPath(shelf.token, "all")}
                title={shelf.name}
                hint="묶음 안으로 들어가기"
                icon="book"
                tone="pink"
              />
            ))}
          </Group>
          {waiting !== null && (
            <Group title="관리">
              <Row
                href="/admin"
                title="회원 관리"
                hint="등급(사진 보관 한도)·등업 신청·계정 보기"
                badge={requests > 0 ? `등업 신청 ${requests}` : undefined}
                icon="member"
                tone="amber"
              />
              <Row
                href="/admin/suggestions"
                title="빠진 곳 추천 관리"
                hint="이용자가 보낸 추천을 보고 반영 여부를 정해요"
                badge={waiting > 0 ? `검토 전 ${waiting}` : undefined}
                icon="pin"
                tone="amber"
              />
            </Group>
          )}
        </>
      )}

      {GUIDE}
    </main>
  );
}

export function MyInfo() {
  const [state, setState] = useState<MyInfoState>("loading");
  const [unread, setUnread] = useState(0);
  const [shelves, setShelves] = useState<ShelfLink[]>([]);
  const [signingOut, setSigningOut] = useState(false);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [requests, setRequests] = useState(0);
  const [userId, setUserId] = useState<string | null>(null);
  const [stats, setStats] = useState<MyStats | null>(null);

  useEffect(() => {
    const load = async () => {
      const supabase = getBrowserClient();
      if (!supabase) return setState("login");
      try {
        const { data } = await currentUser(supabase);
        if (!data.user) return setState("login");
        setState(accountOf(data.user));
        setUserId(data.user.id);
        // 내 기록 숫자는 곁다리다. 못 읽은 칸은 "—"로 둔다. 기다리지 않는다 — 아래 메뉴는 먼저 그린다.
        void Promise.all([fetchTripStats(supabase, data.user.id), fetchQuota(supabase)]).then(([trips, quota]) =>
          setStats({ trips: trips?.trips ?? null, thisYear: trips?.thisYear ?? null, photos: quota?.used ?? null }),
        );
        // 새 소식과 사진첩 줄은 곁다리다. 못 세고 못 읽으면 숫자·줄 없이 조용히 둔다(관리 줄은 그대로 남는다).
        const [replies, hearts, boxes] = await Promise.all([
          fetchUnreadReplyCount(supabase),
          fetchUnreadHeartCount(supabase),
          fetchMailboxes(supabase, data.user.id).catch(() => "failed" as const),
        ]);
        setUnread(replies + hearts);
        // 관리자라면 관리 줄을 낸다. 관리자가 아니거나 못 알아보면 아무것도 내지 않는다.
        if (await isAdmin(supabase, data.user.id)) {
          setWaiting((await countPendingSuggestions(supabase)) ?? 0);
          const asked = await fetchGradeRequests(supabase);
          if (asked !== "failed") setRequests(asked.filter((item) => item.status === "pending").length);
        }
        if (boxes !== "failed") {
          setShelves(boxes.owned.filter((box) => !box.closed).map((box) => ({ id: box.id, name: box.name, token: box.token })));
        }
      } catch {
        setState((current) => (current === "loading" ? "login" : current));
      }
    };
    // 처음 한 번 부른다.
    void load();
  }, []);

  const signOut = async () => {
    const supabase = getBrowserClient();
    if (!supabase || signingOut) return;
    setSigningOut(true);
    try {
      await signOutAndReload(supabase);
    } catch {
      setSigningOut(false);
    }
  };

  return (
    <MyInfoView
      state={state}
      unread={unread}
      shelves={shelves}
      waiting={waiting}
      requests={requests}
      stats={stats}
      storage={userId ? <PhotoQuota userId={userId} /> : null}
      signingOut={signingOut}
      onSignOut={() => void signOut()}
    />
  );
}
