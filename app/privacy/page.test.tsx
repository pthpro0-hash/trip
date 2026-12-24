import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import PrivacyPage from "./page";
import TermsPage from "../terms/page";

/*
  가족 공유는 남에게 내 기록 전체를 여는 일이다. 무엇이 보이는지, 언제 끊기는지, 무엇이
  남는지를 방침과 약관이 말하고 있어야 한다.
*/
describe("개인정보처리방침 · 가족 공유", () => {
  const text = () => render(<PrivacyPage />).container.textContent ?? "";

  it("무엇이 모이는지에 가족 연결이 있다", () => {
    expect(text()).toContain("가족 공유를 쓰실 때");
  });

  it("가족이 무엇을 볼 수 있는지 숨김없이 적는다 — 가리지 않은 기록 전체", () => {
    const t = text();
    expect(t).toContain("이용자의 여행 기록 전체");
    expect(t).toContain("가리지 않은 기록 그대로");
    expect(t).toContain("서로의 이메일");
    expect(t).toContain("8명");
  });

  it("끊으면 즉시 접근이 끊기고, 가족이 올린 것은 남는다고 적는다", () => {
    const t = text();
    expect(t).toContain("그 즉시 접근이 끊깁니다");
    expect(t).toContain("가족이 올려 쌓인 사진과 여행은 이용자의 기록");
  });
});

describe("개인정보처리방침 · 가족 사진첩", () => {
  const text = () => render(<PrivacyPage />).container.textContent ?? "";

  it("무엇이 모이는지에 사진첩·엽서·답장이 있다", () => {
    const t = text();
    expect(t).toContain("가족 사진첩을 쓰실 때");
    expect(t).toContain("받는 분의 답장");
    expect(t).toContain("하트");
  });

  it("엽서를 링크를 아는 누구나 볼 수 있다는 것과 무엇이 실리고 안 실리는지를 적는다", () => {
    const t = text();
    expect(t).toContain("엽서를 받는 분은 로그인하지 않으며");
    expect(t).toContain("링크를 아는 누구나");
    expect(t).toContain("메모와 함께한 사람의 이름은 싣지 않고");
    expect(t).toContain("약 1km");
  });

  it("엽서의 사진은 사진첩 설정에 따라 최대 20장이고, 설정이 사진첩 단위라고 적는다", () => {
    const t = text();
    expect(t).toContain("최대 20장");
    expect(t).toContain("사진첩 설정");
  });

  it("사진첩을 지우면 이 사진첩에만 보낸 엽서와 사진 복사본이 함께 지워진다고 적는다", () => {
    const t = text();
    expect(t).toContain("사진첩을 지우면");
    expect(t).toContain("이 사진첩에만 보낸 엽서");
  });

  it("오래된 엽서의 사진 줄이기는 주인이 눌러야 하고 표지와 하트 받은 사진은 남는다고 적는다", () => {
    const t = text();
    expect(t).toContain("사진 줄이기");
    expect(t).toContain("표지와 하트를 받은 사진은 남습니다");
  });

  it("받는 분이 보낸 가고 싶은 곳이 모이는 것에 있고, 사진첩을 지우면 함께 지워진다고 적는다", () => {
    const t = text();
    expect(t).toContain("가고 싶은 곳(받는 분이 고른 이름과 여행 100선의 곳)");
    expect(t).toContain("답장, 하트, 가고 싶은 곳이 함께 삭제");
  });

  it("받는 분에게서는 계정 정보를 받지 않는다고 적는다", () => {
    expect(text()).toContain("받는 분의 이메일·전화번호는 받지 않습니다");
  });

  it("지우면 복사본도 지워지고, 받는 분이 이미 저장한 것은 지울 수 없다고 적는다", () => {
    const t = text();
    expect(t).toContain("원본 사진을 지우면 엽서의 복사본도 함께 지워지고");
    expect(t).toContain("받는 분이 자기 폰에 저장한 사진은 지울 수 없습니다");
    expect(t).toContain("링크를 새로 만들면 옛 링크는 바로 열리지 않습니다");
  });

  it("메신저가 미리보기를 위해 첫 사진과 인사말 한 줄을 읽어 갈 수 있다고 적는다", () => {
    expect(text()).toContain("미리보기");
  });
});

describe("개인정보처리방침 · 맡기는 곳과 국외 이전", () => {
  const text = () => render(<PrivacyPage />).container.textContent ?? "";

  it("해외에 맡기는 업체마다 받는 곳·정보·나라·때와 방법·목적과 기간을 모두 적는다", () => {
    const { container } = render(<PrivacyPage />);
    for (const [name, contact] of [
      ["Supabase Pte. Ltd.", "privacy@supabase.com"],
      ["Cloudflare, Inc.(미국)", "dpo@cloudflare.com"],
      ["Vercel Inc.(미국)", "privacy@vercel.com"],
    ]) {
      const item = [...container.querySelectorAll("li")].find((li) => li.querySelector(":scope > strong")?.textContent === name);
      for (const part of [`연락처: ${contact}`, "맡기는 정보:", "보관하는 곳:", "보내는 때와 방법:", "맡기는 목적과 기간:"]) {
        expect(item?.textContent, `${name} ${part}`).toContain(part);
      }
    }
  });

  it("큰 사진이 언제부터 Cloudflare 에 있는지, 나라가 정해져 있지 않다는 것까지 숨김없이 적는다", () => {
    const t = text();
    expect(t).toContain("2026년 12월 24일부터 그렇게 하고 있습니다");
    expect(t).toContain("다른 지역에 보관될 수도 있습니다");
  });

  it("사진의 촬영 위치를 카카오에 보낸다고 적는다 — 보내지 않는다고 적으면 거짓이다(app/api/place)", () => {
    const t = text();
    expect(t).toContain("사진의 촬영 위치(좌표)만 운영자 서버가 카카오의 장소 조회 서비스에 보냅니다");
    expect(t).toContain("한국관광공사 · 기상청 — 여행지 정보와 날씨(이용자의 개인정보를 보내지 않습니다)");
  });

  it("원하지 않을 때 거부하는 길과 그때 못 쓰는 것을 적는다", () => {
    const t = text();
    expect(t).toContain("탈퇴를 요청하실 수 있습니다");
    expect(t).toContain("사진을 올리지 않으시면 됩니다");
    expect(t).toContain("기능을 쓰실 수 없습니다");
  });
});

describe("시행일", () => {
  it("방침과 약관 모두 시행일이 적혀 있고, 빈칸 안내가 남아 있지 않다", () => {
    for (const [Page, date] of [
      [PrivacyPage, "2027년 1월 2일"],
      [TermsPage, "2026년 10월 1일"],
    ] as const) {
      const t = render(<Page />).container.textContent ?? "";
      expect(t).toContain(`시행일 ${date}`);
      expect(t).not.toContain("정해 적어주세요");
    }
  });

  it("이용 내역에 어떤 화면·기능을 썼는지 센다고 적고, 로그인한 동안의 것만이며 내용은 담지 않는다고 적는다", () => {
    const t = render(<PrivacyPage />).container.textContent ?? "";
    expect(t).toContain("어떤 화면을 열고 어떤 기능을 썼는지");
    expect(t).toContain("로그인하신 동안의 것만 남기며");
    expect(t).toContain("어떤 기능이 쓰이는지 확인하는 데에만 쓰며");
  });
});

describe("이용약관 · 가족 사진첩", () => {
  const text = () => render(<TermsPage />).container.textContent ?? "";

  it("엽서를 보내는 회원이 받는 분과 내용에 책임을 진다", () => {
    const t = text();
    expect(t).toContain("가족 사진첩");
    expect(t).toContain("엽서에 담는 사진·글에 대한 책임은 보내는 회원에게 있고");
  });

  it("링크가 퍼진 것에 대한 운영자의 책임 한계를 적는다", () => {
    expect(text()).toContain("링크를 받은 사람이 다른 사람에게 전달한 것");
  });

  it("원하지 않는 사람에게 반복해서 엽서를 보내는 것을 금지한다", () => {
    expect(text()).toContain("원하지 않는 사람에게 엽서를 반복해서 보내는 행위");
  });
});

describe("이용약관 · 가족 공유", () => {
  it("권한을 주는 것은 초대한 회원이 정하고, 그 범위의 일은 운영자가 책임지지 않는다", () => {
    const t = render(<TermsPage />).container.textContent ?? "";
    expect(t).toContain("가족 공유");
    expect(t).toContain("초대한 회원이 정하며");
  });
});
