// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
      screen.getByText("Anyone with this link sees fuel and laps of fuel."),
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
