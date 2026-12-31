// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import { RelayManager, SessionShareLinks } from "./session-tools";

vi.mock("@clerk/nextjs", () => {
  const getToken = async () => "token";
  return { useAuth: () => ({ getToken }) };
});

const ID = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER_ID = "7f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const AT = "2026-12-10T00:00:00.000Z";
const link = {
  id: ID,
  sessionId: ID,
  expiresAt: "2026-12-10T04:00:00.000Z",
  maxViewers: 10,
  createdAt: AT,
  revokedAt: null,
  viewers: 0,
};
const device = {
  id: ID,
  label: "Sim PC",
  createdAt: AT,
  lastUsedAt: null,
  revokedAt: null,
};

/** The API's answer per method. A test changes one to make it fail. */
let answers: Record<string, { status: number; body: unknown }>;

beforeEach(() => {
  answers = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const answer = answers[init?.method ?? "GET"];
      if (answer === undefined) {
        throw new TypeError("network error");
      }
      return new Response(
        answer.status === 204 ? null : JSON.stringify(answer.body),
        { status: answer.status },
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderLinks() {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LiveStoreProvider store={store}>
        <SessionShareLinks sessionId={ID} />
      </LiveStoreProvider>
    </NextIntlClientProvider>,
  );
  return store;
}

function renderRelays() {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <RelayManager />
    </NextIntlClientProvider>,
  );
}

const alertText = async () => (await screen.findByRole("alert")).textContent;
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("SessionShareLinks", () => {
  it("tells a failed load from an empty list, and can try again", async () => {
    renderLinks();
    expect(await alertText()).toContain("Couldn't load your share links.");
    expect(screen.queryByText("No share links yet.")).toBeNull();

    answers.GET = { status: 200, body: { links: [] } };
    press("Try again");
    expect(await screen.findByText("No share links yet.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [500, "Couldn't create a link. Try again in a moment."],
    [
      409,
      "Couldn't create a link. This session has ended, or you have too many active links and need to revoke one.",
    ],
  ])("says when a create fails with %i", async (status, message) => {
    answers = {
      GET: { status: 200, body: { links: [] } },
      POST: { status, body: {} },
    };
    renderLinks();
    await screen.findByText("No share links yet.");
    press("Create link");
    expect(await alertText()).toBe(message);
  });

  it("says when a revoke fails, and clears it once one works", async () => {
    answers = {
      GET: { status: 200, body: { links: [link] } },
      DELETE: { status: 503, body: {} },
    };
    renderLinks();
    await screen.findByText("0 viewers");
    press("Revoke");
    expect(await alertText()).toContain("Couldn't revoke the link");
    expect(screen.getByText("0 viewers")).toBeTruthy();

    answers = {
      GET: { status: 200, body: { links: [{ ...link, revokedAt: AT }] } },
      DELETE: { status: 204, body: null },
    };
    await vi.waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Revoke" })
          .disabled,
      ).toBe(false),
    );
    press("Revoke");
    expect(await screen.findByText(/Revoked/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("follows the live viewer count of each link", async () => {
    answers.GET = {
      status: 200,
      body: { links: [link, { ...link, id: OTHER_ID }] },
    };
    const store = renderLinks();
    expect(await screen.findAllByText("0 viewers")).toHaveLength(2);

    const message = live("session.viewers", 0);
    message.payload = {
      spectators: 2,
      links: [{ shareLinkId: ID, viewers: 2 }],
    };
    act(() => store.dispatch({ type: "message", message }));
    expect(screen.getByText("2 viewers")).toBeTruthy();
    expect(screen.getAllByText("0 viewers")).toHaveLength(1);
  });

  it("doesn't say Copied without a clipboard", async () => {
    answers = {
      GET: { status: 200, body: { links: [] } },
      POST: { status: 201, body: { ...link, code: "AB23CD" } },
    };
    renderLinks();
    await screen.findByText("No share links yet.");
    press("Create link");
    await screen.findByText("AB23CD");
    // jsdom has no navigator.clipboard, like a page without HTTPS.
    press("Copy");
    expect(await alertText()).toContain("/en/view#AB23CD");
    expect(screen.queryByText("Copied")).toBeNull();
  });
});

describe("RelayManager", () => {
  it("doesn't say no relay is paired when the list failed to load", async () => {
    answers.GET = { status: 503, body: {} };
    renderRelays();
    expect(await alertText()).toContain("Couldn't load your relays.");
    expect(screen.queryByText("No relay is paired yet.")).toBeNull();
  });

  it("says when pairing or revoking fails", async () => {
    answers.GET = { status: 200, body: { devices: [device] } };
    renderRelays();
    await screen.findByText("Sim PC");
    press("Revoke");
    expect(await alertText()).toContain("Couldn't revoke the relay");
    press("New pairing code");
    await screen.findByText(
      "Couldn't create a pairing code. Try again in a moment.",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });
});
