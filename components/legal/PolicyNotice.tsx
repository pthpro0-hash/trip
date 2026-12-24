import Link from "next/link";
import { isPolicyNoticeOn, POLICY_EFFECTIVE } from "@/lib/policyNotice";

/** 방침이 곧 바뀐다는 알림. 시행일이 되면 아무것도 그리지 않는다. */
export function PolicyNotice() {
  if (!isPolicyNoticeOn()) return null;
  return (
    <Link href="/privacy" className="block rounded-2xl bg-accent-soft px-4 py-3 text-[14px] leading-relaxed text-text">
      <strong className="font-semibold">{POLICY_EFFECTIVE}부터 개인정보처리방침이 바뀝니다.</strong> 큰 사진을 보관하는 곳에
      Cloudflare가 더해졌어요. <span className="text-accent underline underline-offset-2">자세히 보기</span>
    </Link>
  );
}
