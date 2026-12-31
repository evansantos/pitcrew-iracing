// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpectatorFromHash } from "@/components/live/spectator-live";
import en from "@/messages/en.json";

class QuietSocket {
  static urls: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    QuietSocket.urls.push(url);
  }
  close() {}
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  QuietSocket.urls = [];
  window.history.replaceState(null, "", "/");
});

function renderSpectator() {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <SpectatorFromHash units="metric" />
    </NextIntlClientProvider>,
  );
}

describe("spectator fragment", () => {
  it("posts the fragment and never puts the code on a path", async () => {
    window.history.replaceState(null, "", "/en/view#AB23CD");
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: String(init?.body) });
        return new Response(
          JSON.stringify({
            ticket: "plt_spectator",
            expiresAt: "2026-12-10T04:00:00.000Z",
            shareExpiresAt: "2026-12-10T05:00:00.000Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }),
    );
    vi.stubGlobal("WebSocket", QuietSocket);

    renderSpectator();

    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const request = new URL(calls[0]?.url ?? "");
    expect(request.pathname).toBe("/share/live-ticket");
    expect(request.search).toBe("");
    expect(request.hash).toBe("");
    expect(request.href.includes("AB23CD")).toBe(false);
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ code: "AB23CD" });
    expect(window.location.pathname).toBe("/en/view");
    expect(window.location.pathname.includes("AB23CD")).toBe(false);
    expect(window.location.hash).toBe("#AB23CD");
    expect(QuietSocket.urls.some((url) => url.includes("AB23CD"))).toBe(false);
    expect(screen.getByText(/share link/)).toBeTruthy();
  });

  /** Answers every ticket request with a 404 and records the codes asked for. */
  function refuseAll() {
    const codes: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        codes.push((JSON.parse(String(init?.body)) as { code: string }).code);
        return new Response("{}", { status: 404 });
      }),
    );
    vi.stubGlobal("WebSocket", QuietSocket);
    return codes;
  }

  it("follows a new link pasted into the same tab", async () => {
    window.history.replaceState(null, "", "/en/view#ZZZZZZ");
    const codes = refuseAll();
    renderSpectator();
    await waitFor(() => expect(codes).toEqual(["ZZZZZZ"]));

    act(() => {
      window.history.replaceState(null, "", "/en/view#AB23CD");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(codes).toEqual(["ZZZZZZ", "AB23CD"]));
  });

  function enter(value: string) {
    fireEvent.change(screen.getByRole("textbox", { name: "Share code" }), {
      target: { value },
    });
    fireEvent.click(screen.getByRole("button", { name: "Watch" }));
  }

  it.each(["/en/view", "/en/view#"])(
    "asks for a code at %s instead of saying not found",
    async (href) => {
      window.history.replaceState(null, "", href);
      const codes = refuseAll();
      renderSpectator();
      expect(screen.queryByRole("alert")).toBeNull();

      enter("nope");
      expect(screen.getByRole("alert").textContent).toMatch(
        /isn't a share code/,
      );
      expect(codes).toEqual([]);

      enter(" ab23cd");
      await waitFor(() => expect(codes).toEqual(["AB23CD"]));
      expect(window.location.hash).toBe("#AB23CD");
      expect(window.location.pathname).toBe("/en/view");
    },
  );

  it("takes another code, or the same one again, after a refusal", async () => {
    window.history.replaceState(null, "", "/en/view#ZZZZZZ");
    const codes = refuseAll();
    renderSpectator();
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /wasn't found/,
    );
    enter("ZZZZZZ");
    await waitFor(() => expect(codes).toEqual(["ZZZZZZ", "ZZZZZZ"]));
    await screen.findByRole("alert");
    enter("AB23CD");
    await waitFor(() => expect(codes).toEqual(["ZZZZZZ", "ZZZZZZ", "AB23CD"]));
  });

  it.each(["/en/view#nope"])(
    "shows not found for %s and does not send a code",
    async (href) => {
      window.history.replaceState(null, "", href);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      renderSpectator();

      expect((await screen.findByRole("alert")).textContent).toMatch(
        /wasn't found/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/en/view");
      expect(window.location.pathname.includes("nope")).toBe(false);
    },
  );
});
