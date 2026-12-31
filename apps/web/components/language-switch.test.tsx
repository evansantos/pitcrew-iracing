// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "@/messages/en.json";
import { LanguageSwitch } from "./language-switch";

// The path without its locale, as next-intl's hook gives it.
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => window.location.pathname.replace(/^\/en/, "") || "/",
}));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function renderAt(href: string) {
  window.history.replaceState(null, "", href);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LanguageSwitch />
    </NextIntlClientProvider>,
  );
}

const target = () =>
  screen.getByRole("link", { name: "Português (Brasil)" }).getAttribute("href");

describe("LanguageSwitch", () => {
  it("keeps the page and the share code", () => {
    renderAt("/en/view#AB23CD");
    expect(target()).toBe("/pt-BR/view#AB23CD");

    act(() => {
      window.history.replaceState(null, "", "/en/view#EF45GH");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(target()).toBe("/pt-BR/view#EF45GH");
  });

  it("goes from home to home and marks the current language", () => {
    renderAt("/en");
    expect(target()).toBe("/pt-BR");
    expect(
      screen
        .getByRole("link", { name: "English" })
        .getAttribute("aria-current"),
    ).toBe("true");
  });
});
