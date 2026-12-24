import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { PolicyNotice } from "./PolicyNotice";

describe("방침이 바뀐다는 알림", () => {
  afterEach(() => void vi.useRealTimers());
  const at = (time: string) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(time));
    render(<PolicyNotice />);
  };

  it("시행일 전에는 바뀌는 날과 까닭을 알리고 방침으로 이어 준다", () => {
    at("2027-01-01T23:59:00+09:00");
    const link = screen.getByRole("link", { name: /2027년 1월 2일부터 개인정보처리방침이 바뀝니다/ });
    expect(link).toHaveAttribute("href", "/privacy");
    expect(link.textContent).toContain("Cloudflare");
  });

  it("시행일이 되면 사라진다", () => {
    at("2027-01-02T00:00:00+09:00");
    expect(screen.queryByRole("link")).toBeNull();
  });
});
