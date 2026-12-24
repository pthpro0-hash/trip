/*
  개인정보처리방침이 바뀌는 것을 미리 알리는 때.

  방침(11항)이 "시행일 7일 전부터 서비스 화면에 알립니다"라고 약속한다. 시행일은 이 글을 웹사이트에 올린 날에서 7일 뒤보다
  이르면 안 된다 — 늦게 올리면 날짜도 함께 미룬다. 시행일이 되면 알림은 저절로 사라지고 방침만 남는다.
*/
export const POLICY_EFFECTIVE = "2027년 1월 2일";
const POLICY_EFFECTIVE_AT = Date.parse("2027-01-02T00:00:00+09:00");

export const isPolicyNoticeOn = (now: number = Date.now()): boolean => now < POLICY_EFFECTIVE_AT;
