// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ptBR from "@/messages/pt-BR.json";
import { SessionStarted, SessionType } from "./session-facts";

beforeEach(() => {
  // Three hours behind UTC all year.
  vi.stubEnv("TZ", "America/Sao_Paulo");
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

function inPortuguese(ui: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pt-BR" messages={ptBR} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>
  );
}

describe("session facts", () => {
  it("shows the start in the viewer's time zone", () => {
    render(inPortuguese(<SessionStarted at="2026-12-31T02:11:38.000Z" />));
    expect(screen.getByText(/2026/).textContent).toBe(
      "30 de dez. de 2026, 23:11",
    );
  });

  it("names the zone while the viewer's is unknown", () => {
    expect(
      renderToString(
        inPortuguese(<SessionStarted at="2026-12-31T02:11:38.000Z" />),
      ),
    ).toContain("31 de dez. de 2026, 02:11 UTC");
  });

  it("translates the session type and keeps one it doesn't know", () => {
    render(inPortuguese(<SessionType type="race" />));
    expect(screen.getByText("Corrida")).toBeTruthy();
    render(inPortuguese(<SessionType type="Open Qualify" />));
    expect(screen.getByText("Open Qualify")).toBeTruthy();
  });
});
