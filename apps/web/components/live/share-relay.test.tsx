// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "@/messages/en.json";
import { RelayDevices } from "./relay-devices";
import { ShareLinks } from "./share-links";

afterEach(() => {
  cleanup();
});

const link = {
  id: "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  sessionId: "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  expiresAt: "2026-12-10T04:00:00.000Z",
  maxViewers: 10,
  createdAt: "2026-12-10T00:00:00.000Z",
  revokedAt: null,
  viewers: 2,
};

function wrap(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

describe("share and relay controls", () => {
  it("creates, copies, and revokes a share link", () => {
    const onCreate = vi.fn();
    const onRevoke = vi.fn();
    const onCopy = vi.fn();
    wrap(
      <ShareLinks
        links={[link]}
        createdCode="AB23CD"
        onCreate={onCreate}
        onRevoke={onRevoke}
        onCopy={onCopy}
      />,
    );
    expect(
      screen.getByText(
        /^Anyone with this link sees this session live: the driver's name, .*speed, gear, lap, position, fuel, and the other cars and their positions\.$/,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(onCreate).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    const copied = onCopy.mock.calls[0]?.[0] as string;
    const url = new URL(copied);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe("/en/view");
    expect(url.hash).toBe("#AB23CD");
    expect(url.pathname.includes("AB23CD")).toBe(false);
    expect(copied.includes("/view/AB23CD")).toBe(false);
    expect(screen.getByText("AB23CD")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(onRevoke).toHaveBeenCalledWith(link.id);
    expect(screen.getByText(/2 viewers/)).toBeTruthy();
  });

  it("says Copied only once the link is on the clipboard", async () => {
    let finish = () => {};
    const onCopy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const ui = (code: string) => (
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <ShareLinks
          links={[]}
          createdCode={code}
          onCreate={() => {}}
          onRevoke={() => {}}
          onCopy={onCopy}
        />
      </NextIntlClientProvider>
    );
    const view = render(ui("AB23CD"));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
    finish();
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();

    // Another link has not been copied yet.
    view.rerender(ui("EF45GH"));
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  });

  it("shows the link to select when copying fails", async () => {
    wrap(
      <ShareLinks
        links={[]}
        createdCode="AB23CD"
        onCreate={() => {}}
        onRevoke={() => {}}
        onCopy={() => Promise.reject(new Error("denied"))}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        `${window.location.origin}/en/view#AB23CD`,
      );
    });
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
  });

  it("pairs a relay and revokes a device", () => {
    const onPair = vi.fn();
    const onRevoke = vi.fn();
    wrap(
      <RelayDevices
        devices={[
          {
            id: link.id,
            label: "Sim PC",
            createdAt: link.createdAt,
            lastUsedAt: null,
            revokedAt: null,
          },
        ]}
        pairingCode="WXYZ-2345"
        onPair={onPair}
        onRevoke={onRevoke}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "New pairing code" }));
    expect(onPair).toHaveBeenCalledOnce();
    expect(screen.getByText("WXYZ-2345")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(onRevoke).toHaveBeenCalledWith(link.id);
    expect(screen.getByText("Sim PC")).toBeTruthy();
  });
});
