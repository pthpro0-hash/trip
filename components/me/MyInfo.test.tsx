import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const TOKEN_A = "A".repeat(43);
const TOKEN_B = "B".repeat(43);
const shelf = (id: string, name: string, token: string, over: { closed?: boolean } = {}) => ({ id, name, token, closed: false, ...over });

const state = vi.hoisted(() => ({
  client: true,
  user: null as null | { id?: string; user_metadata?: Record<string, unknown>; email?: string },
  boxes: { owned: [], joined: [] } as { owned: unknown[]; joined: unknown[] } | "failed" | "throw",
  replies: 0,
  hearts: 0,
  signOut: vi.fn(),
  admin: false,
  waiting: 0,
}));

vi.mock("@/lib/supabase/client", () => ({
  getBrowserClient: () => (state.client ? { auth: { getUser: async () => ({ data: { user: state.user } }) } } : null),
}));
vi.mock("@/lib/supabase/postcards", () => ({
  fetchUnreadReplyCount: async () => state.replies,
  fetchUnreadHeartCount: async () => state.hearts,
}));
vi.mock("@/lib/supabase/mailbox", () => ({
  fetchMailboxes: async () => {
    if (state.boxes === "throw") throw new Error("network");
    return state.boxes;
  },
}));
vi.mock("@/lib/signOut", () => ({ signOutAndReload: state.signOut }));
vi.mock("@/lib/supabase/spotSuggestions", () => ({
  isAdmin: async () => state.admin,
  countPendingSuggestions: async () => state.waiting,
}));

const { MyInfo, MyInfoView } = await import("./MyInfo");

const hrefOf = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("href");

describe("MyInfo · 내 정보 메뉴", () => {
  beforeEach(() => {
    state.client = true;
    state.user = { id: "u1", user_metadata: { full_name: "김지민", avatar_url: "https://img.example/a.png" }, email: "jimin@example.com" };
    state.boxes = { owned: [], joined: [] };
    state.replies = 0;
    state.hearts = 0;
    state.signOut.mockReset();
    state.admin = false;
    state.waiting = 0;
  });

  describe("로그인했을 때", () => {
    describe("관리자에게만", () => {
      it("관리자가 아니면 관리 줄이 없다", async () => {
        render(<MyInfo />);
        await screen.findByRole("link", { name: /가족 사진첩/ });
        expect(screen.queryByRole("link", { name: /빠진 곳 추천 관리/ })).toBeNull();
      });

      it("관리자면 '관리' 묶음에 추천 관리 줄이 있고 검토 전 수를 알린다", async () => {
        state.admin = true;
        state.waiting = 3;
        render(<MyInfo />);
        const link = await screen.findByRole("link", { name: /빠진 곳 추천 관리/ });
        expect(link.getAttribute("href")).toBe("/admin/suggestions");
        expect(link.textContent).toContain("검토 전 3");
      });

      it("검토 전이 없으면 숫자 없이 줄만 있다", async () => {
        state.admin = true;
        render(<MyInfo />);
        const link = await screen.findByRole("link", { name: /빠진 곳 추천 관리/ });
        expect(link.textContent).not.toContain("검토 전");
      });
    });

    it("누구로 들어와 있는지 이름과 사진을 보여 준다", async () => {
      const { container } = render(<MyInfo />);
      expect(await screen.findByText("김지민")).toBeTruthy();
      expect(container.querySelector("img")?.getAttribute("src")).toBe("https://img.example/a.png");
    });

    it("가족 · 안내의 길이 한 곳에 모여 있다 — 보관함 정리·해외 이름은 앱이 알아서 해 줄이 없다", async () => {
      render(<MyInfo />);
      await screen.findByText("김지민");
      expect(hrefOf(/^가족 공유/)).toBe("/family");
      expect(hrefOf(/^가족 사진첩/)).toBe("/mailboxes");
      expect(screen.queryByRole("link", { name: /^보관함 정리/ })).toBeNull();
      expect(screen.queryByText(/해외 장소 이름/)).toBeNull();
      expect(hrefOf(/^도움말/)).toBe("/help");
      expect(hrefOf(/^개인정보처리방침/)).toBe("/privacy");
      expect(hrefOf(/^이용약관/)).toBe("/terms");
    });

    it("묶음마다 이름이 있다 — 가족 / 안내", async () => {
      render(<MyInfo />);
      await screen.findByText("김지민");
      for (const title of ["가족", "안내"]) expect(screen.getByRole("heading", { name: title })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "내 자료" })).toBeNull();
    });

    it("길마다 한 줄 설명이 있어 무엇인지 알 수 있다", async () => {
      render(<MyInfo />);
      await screen.findByText("김지민");
      expect(within(screen.getByRole("link", { name: /^가족 공유/ })).getByText(/가족을 초대해/)).toBeTruthy();
      expect(within(screen.getByRole("link", { name: /^가족 사진첩/ })).getByText(/부모님께 엽서/)).toBeTruthy();
    });

    it("새 소식이 없으면 사진첩 줄에 숫자가 없다", async () => {
      render(<MyInfo />);
      await screen.findByText("김지민");
      expect(screen.queryByText(/새 소식/)).toBeNull();
    });

    it("새 답장·하트를 더해 사진첩 줄에 알린다", async () => {
      state.replies = 1;
      state.hearts = 2;
      render(<MyInfo />);
      const row = await screen.findByRole("link", { name: /^가족 사진첩/ });
      await waitFor(() => expect(within(row).getByText("새 소식 3")).toBeTruthy());
    });

    /*
      묶음은 가족 사진첩(관리 화면)과 미리보기를 거쳐야 겨우 닿았다. 내 정보에서 사진첩마다 줄을 내어,
      누르면 그 사진첩 안(묶음)으로 바로 들어간다.
    */
    describe("내 사진첩 속으로", () => {
      it("내가 만든 사진첩마다 줄이 하나씩 있고, 누르면 그 사진첩 안(묶음)으로 들어간다", async () => {
        state.boxes = {
          owned: [shelf("1", "우리 엄마 아빠", TOKEN_A), shelf("2", "시댁", TOKEN_B)],
          joined: [],
        };
        render(<MyInfo />);
        const first = await screen.findByRole("link", { name: /^우리 엄마 아빠/ });
        // 미리보기 방식 — 열어 본 표시·답장·하트는 부모님께 가지 않고, 안 열어 본 엽서도 묶음에 보인다.
        expect(first).toHaveAttribute("href", `/m/${TOKEN_A}?preview=all`);
        expect(screen.getByRole("link", { name: /^시댁/ })).toHaveAttribute("href", `/m/${TOKEN_B}?preview=all`);
      });

      it("줄에 무엇이 열리는지 한 줄로 알려 준다", async () => {
        state.boxes = { owned: [shelf("1", "우리 엄마 아빠", TOKEN_A)], joined: [] };
        render(<MyInfo />);
        const row = await screen.findByRole("link", { name: /^우리 엄마 아빠/ });
        expect(within(row).getByText(/묶음/)).toBeTruthy();
      });

      it("관리 화면으로 가는 '가족 사진첩' 줄은 그대로 있다 — 설정·보낸 엽서는 거기서", async () => {
        state.boxes = { owned: [shelf("1", "우리 엄마 아빠", TOKEN_A)], joined: [] };
        render(<MyInfo />);
        await screen.findByRole("link", { name: /^우리 엄마 아빠/ });
        expect(hrefOf(/^가족 사진첩/)).toBe("/mailboxes");
      });

      it("사진첩 줄은 '가족' 묶음 안에, 가족 사진첩 줄 바로 아래에 있다", async () => {
        state.boxes = { owned: [shelf("1", "우리 엄마 아빠", TOKEN_A)], joined: [] };
        render(<MyInfo />);
        const mine = await screen.findByRole("link", { name: /^우리 엄마 아빠/ });
        const manage = screen.getByRole("link", { name: /^가족 사진첩/ });
        expect(manage.compareDocumentPosition(mine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        const group = mine.closest("section");
        expect(group?.querySelector("h2")?.textContent).toBe("가족");
        expect(group?.contains(manage)).toBe(true);
      });

      it("닫아 둔 사진첩은 줄을 내지 않는다 — 부모님께도 아무것도 안 보이니 들어갈 것이 없다", async () => {
        state.boxes = {
          owned: [shelf("1", "우리 엄마 아빠", TOKEN_A), shelf("2", "닫은 사진첩", TOKEN_B, { closed: true })],
          joined: [],
        };
        render(<MyInfo />);
        await screen.findByRole("link", { name: /^우리 엄마 아빠/ });
        expect(screen.queryByRole("link", { name: /^닫은 사진첩/ })).toBeNull();
      });

      it("보내는 사람으로만 들어간 남의 사진첩은 줄을 내지 않는다", async () => {
        state.boxes = { owned: [], joined: [shelf("9", "남의 사진첩", TOKEN_B)] };
        render(<MyInfo />);
        await screen.findByText("김지민");
        await waitFor(() => expect(screen.queryByRole("link", { name: /^남의 사진첩/ })).toBeNull());
      });

      it("사진첩이 하나도 없으면 사진첩 줄 없이 '가족 사진첩' 줄만 있다", async () => {
        render(<MyInfo />);
        await screen.findByText("김지민");
        expect(hrefOf(/^가족 사진첩/)).toBe("/mailboxes");
        expect(screen.queryByRole("link", { name: /묶음 안으로/ })).toBeNull();
      });

      it("사진첩을 못 읽어도 나머지는 그대로다 — 관리 줄과 새 소식은 남는다", async () => {
        state.replies = 1;
        state.boxes = "failed";
        render(<MyInfo />);
        const row = await screen.findByRole("link", { name: /^가족 사진첩/ });
        await waitFor(() => expect(within(row).getByText("새 소식 1")).toBeTruthy());
        expect(screen.queryByRole("link", { name: /묶음 안으로/ })).toBeNull();
      });

      it("사진첩을 읽다가 오류가 나도 화면이 무너지지 않는다", async () => {
        state.replies = 2;
        state.boxes = "throw";
        render(<MyInfo />);
        const row = await screen.findByRole("link", { name: /^가족 사진첩/ });
        await waitFor(() => expect(within(row).getByText("새 소식 2")).toBeTruthy());
        expect(screen.getByRole("link", { name: /^가족 공유/ })).toBeTruthy();
      });

      it("로그인하지 않았으면 사진첩 줄도 없다", async () => {
        state.user = null;
        state.boxes = { owned: [shelf("1", "우리 엄마 아빠", TOKEN_A)], joined: [] };
        render(<MyInfo />);
        await screen.findByRole("link", { name: "로그인하기" });
        expect(screen.queryByRole("link", { name: /^우리 엄마 아빠/ })).toBeNull();
      });
    });

    it("로그아웃을 누르면 로그아웃한다", async () => {
      render(<MyInfo />);
      fireEvent.click(await screen.findByRole("button", { name: "로그아웃" }));
      await waitFor(() => expect(state.signOut).toHaveBeenCalledTimes(1));
    });

    it("로그아웃은 맨 위, 제목 옆에 있다 — 아래까지 내려가지 않아도 된다", async () => {
      render(<MyInfo />);
      const button = await screen.findByRole("button", { name: "로그아웃" });
      expect(button.closest("header")).toBe(screen.getByRole("heading", { level: 1, name: "내 정보" }).closest("header"));
    });

    it("로그아웃하는 동안에는 다시 누를 수 없다", async () => {
      state.signOut.mockReturnValue(new Promise(() => undefined));
      render(<MyInfo />);
      const button = await screen.findByRole("button", { name: "로그아웃" });
      fireEvent.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      fireEvent.click(button);
      expect(state.signOut).toHaveBeenCalledTimes(1);
    });
  });

  describe("로그인하지 않았을 때", () => {
    beforeEach(() => {
      state.user = null;
    });

    it("로그인하면 무엇을 쓸 수 있는지 알리고 로그인으로 보낸다 — 돌아올 곳은 내 정보", async () => {
      render(<MyInfo />);
      expect(await screen.findByText(/로그인하면 가족 공유·가족 사진첩을 쓸 수 있어요/)).toBeTruthy();
      expect(screen.getByRole("link", { name: "로그인하기" })).toHaveAttribute("href", "/login?next=/me");
    });

    it("로그인해야 하는 길과 로그아웃은 내지 않는다 — 안내만 남는다", async () => {
      render(<MyInfo />);
      await screen.findByRole("link", { name: "로그인하기" });
      expect(screen.queryByRole("link", { name: /^가족 공유/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /^가족 사진첩/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /^보관함 정리/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "로그아웃" })).toBeNull();
      expect(hrefOf(/^도움말/)).toBe("/help");
      expect(hrefOf(/^개인정보처리방침/)).toBe("/privacy");
      expect(hrefOf(/^이용약관/)).toBe("/terms");
    });

    it("로그인 설정이 아예 없는 환경에서도 같다", async () => {
      state.client = false;
      render(<MyInfo />);
      expect(await screen.findByRole("link", { name: "로그인하기" })).toBeTruthy();
    });
  });

  it("알아보는 동안에는 로그인 단추를 내지 않는다 — 스쳤다 바뀌면 잘못 누르게 된다", () => {
    render(<MyInfo />);
    expect(screen.queryByRole("link", { name: "로그인하기" })).toBeNull();
    expect(screen.getByText("불러오는 중…")).toBeTruthy();
  });
});

/*
  A안 — 위에서부터 프로필 카드(사진·이름·어떤 계정), 내 기록 숫자 세 칸, 사진 보관, 아이콘이 붙은 메뉴 묶음.
*/
describe("MyInfoView · 프로필 카드와 내 기록", () => {
  const base = { unread: 0, signingOut: false, onSignOut: () => undefined };

  it("사진이 없으면 이름 첫 글자를 둥글게 보이고, 어떤 계정으로 들어왔는지 적는다", () => {
    render(<MyInfoView {...base} state={{ name: "박태희", provider: "kakao" }} />);
    const card = screen.getByRole("region", { name: "내 계정" });
    expect(within(card).getByText("박태희")).toBeTruthy();
    expect(within(card).getByText("카카오로 로그인")).toBeTruthy();
    expect(card.textContent).toContain("박");
    expect(card.querySelector("img")).toBeNull();
  });

  it("내 기록 숫자 세 칸 — 여행 · 사진 · 올해 여행. 모르는 칸은 —", () => {
    const { rerender } = render(<MyInfoView {...base} state={{ name: "박태희" }} stats={{ trips: 23, photos: 1240, thisYear: 6 }} />);
    const stats = screen.getByLabelText("내 기록");
    expect(stats.textContent).toContain("23");
    expect(stats.textContent).toContain("1,240");
    expect(stats.textContent).toContain("6");
    expect(stats.textContent).toContain("올해 여행");
    rerender(<MyInfoView {...base} state={{ name: "박태희" }} stats={{ trips: 23, photos: null, thisYear: 6 }} />);
    expect(screen.getByLabelText("내 기록").textContent).toContain("—");
  });

  it("메뉴 줄마다 아이콘이 있다 — 글을 읽지 않아도 알아보게", () => {
    render(<MyInfoView {...base} state={{ name: "박태희" }} />);
    for (const name of [/^가족 공유/, /^가족 사진첩/, /^도움말/]) {
      expect(screen.getByRole("link", { name }).querySelector("svg")).not.toBeNull();
    }
  });
});
