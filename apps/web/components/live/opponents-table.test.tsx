// @vitest-environment jsdom
import type { StrategyMessage, StrategyPayload } from "@pitcrew/protocol";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION, snapshotWith } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import ptBR from "@/messages/pt-BR.json";
import { OpponentsTable } from "./opponents-table";

afterEach(() => {
  cleanup();
});

const pit = {
  stops: 0,
  lastStopLap: null,
  inPitLane: false,
  lastPitLaneTimeS: null,
  stintLaps: 2,
};

function standing(
  carIdx: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    carIdx,
    carClass: "GT3",
    overallPosition: carIdx + 1,
    classPosition: carIdx + 1,
    lapCountSource: "sdk",
    gapToClassLeaderS: carIdx === 0 ? 0 : carIdx * 1.1,
    intervalToCarAheadS: carIdx === 0 ? null : 1.1,
    lapsToClassLeader: 0,
    recentPaceS: 90 + carIdx * 0.1,
    pit,
    ...extra,
  };
}

function rival(
  carIdx: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...standing(carIdx),
    carNumber: String(10 + carIdx),
    label: `#${10 + carIdx}`,
    gapToPlayerS: carIdx === 0 ? 0 : -carIdx,
    lapsAheadOfPlayer: 0,
    lapsBehindPlayer: 0,
    gapTrend: { trend: "stable", rateSPerLap: 0 },
    consent: false,
    displayName: null,
    ...extra,
  };
}

function okRivals(
  rivals: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): NonNullable<StrategyPayload["rivals"]> {
  return {
    status: "ok",
    playerClass: "GT3",
    player: standing(0, { classPosition: 2, overallPosition: 2 }),
    rivals,
    pitLoss: null,
    degradation: null,
    undercut: {
      status: "insufficient_data",
      reason: "no_degradation_model",
      targetCarIdx: 1,
    },
    overcut: {
      status: "insufficient_data",
      reason: "no_degradation_model",
      targetCarIdx: 1,
    },
    ...extra,
  } as NonNullable<StrategyPayload["rivals"]>;
}

function strategyWith(
  seq: number,
  rivals: StrategyPayload["rivals"],
): StrategyMessage {
  const message = live("strategy.recommendation", seq);
  return {
    ...message,
    payload: { ...message.payload, rivals },
  };
}

function setup(locale: "en" | "pt-BR" = "en") {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : ptBR}
      timeZone="UTC"
    >
      <LiveStoreProvider store={store}>
        <OpponentsTable />
      </LiveStoreProvider>
    </NextIntlClientProvider>,
  );
  return store;
}

function feed(store: LiveStore, ...messages: StrategyMessage[]) {
  act(() => {
    for (const message of messages) {
      store.dispatch({ type: "message", message });
    }
  });
}

function table(name = "Opponents") {
  return within(screen.getByRole("region", { name }));
}

function cell(row: HTMLElement, header: string) {
  const tableEl = row.closest("table");
  if (tableEl === null) {
    throw new Error("row is not in a table");
  }
  const headers = [...tableEl.querySelectorAll("th")].map(
    (th) => th.textContent,
  );
  const index = headers.indexOf(header);
  if (index < 0) {
    throw new Error(`missing column ${header}`);
  }
  const value = row.querySelectorAll("td")[index]?.textContent;
  if (value === undefined) {
    throw new Error(`missing cell ${header}`);
  }
  return value;
}

describe("OpponentsTable", () => {
  it("filters the standings by class", () => {
    const store = setup();
    act(() => {
      store.dispatch({
        type: "message",
        message: live("session.info", 0),
      });
    });
    feed(
      store,
      strategyWith(
        1,
        okRivals([
          rival(1, { carClass: "GT3", carNumber: "12", label: "#12" }),
          rival(2, {
            carClass: "GT4",
            carNumber: "3",
            label: "#3",
            classPosition: 1,
            overallPosition: 3,
          }),
        ]),
      ),
    );

    const opponents = table();
    expect(opponents.getByText("P2 #12")).toBeTruthy();
    expect(opponents.getByText("P1 #3")).toBeTruthy();

    fireEvent.click(opponents.getByRole("button", { name: "GT4" }));
    expect(opponents.queryByText("P2 #12")).toBeNull();
    expect(opponents.getByText("P1 #3")).toBeTruthy();

    fireEvent.click(opponents.getByRole("button", { name: "GT3" }));
    expect(opponents.getByText("P2 #12")).toBeTruthy();
    expect(opponents.queryByText("P1 #3")).toBeNull();
    expect(opponents.getByText("PitCrew Dev")).toBeTruthy();
  });

  it("anonymizes other drivers unless they consented", () => {
    const store = setup();
    act(() => {
      store.dispatch({
        type: "message",
        message: live("session.info", 0),
      });
    });
    feed(
      store,
      strategyWith(
        1,
        okRivals([
          rival(1, {
            carNumber: "12",
            classPosition: 1,
            overallPosition: 1,
            consent: false,
            displayName: null,
          }),
          rival(2, {
            carNumber: "3",
            classPosition: 3,
            overallPosition: 3,
            consent: true,
            displayName: "Consented Driver",
          }),
        ]),
      ),
    );

    const opponents = table();
    expect(opponents.getByText("PitCrew Dev")).toBeTruthy();
    expect(opponents.getByText("P1 #12")).toBeTruthy();
    expect(opponents.getByText("Consented Driver")).toBeTruthy();
    expect(opponents.queryByText("Hidden Name")).toBeNull();
    expect(screen.queryByText(/member/i)).toBeNull();
  });

  it("explains that rivals need the player's car class", () => {
    const store = setup();
    feed(
      store,
      strategyWith(1, {
        status: "insufficient_data",
        reason: "player_class_unknown",
      }),
    );

    const opponents = table();
    expect(
      opponents.getByText(
        /Rivals need your car class. This relay hasn't sent it yet/,
      ),
    ).toBeTruthy();
    expect(opponents.queryByRole("table")).toBeNull();
  });

  it("renders a 60-car field", () => {
    const store = setup();
    act(() => {
      store.dispatch({
        type: "message",
        message: live("session.info", 0),
      });
    });
    const rivals = Array.from({ length: 59 }, (_, index) =>
      rival(index + 1, {
        overallPosition: index + 2,
        classPosition: index + 2,
      }),
    );
    feed(store, strategyWith(1, okRivals(rivals)));
    expect(table().getAllByRole("row")).toHaveLength(61);
  });

  it("does not re-render the table when only RPM on a snapshot changes", () => {
    const renders = vi.fn();
    const store = createLiveStore(SESSION);
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <LiveStoreProvider store={store}>
          <Profiler id="opponents" onRender={renders}>
            <OpponentsTable />
          </Profiler>
        </LiveStoreProvider>
      </NextIntlClientProvider>,
    );
    act(() => {
      store.dispatch({ type: "message", message: live("session.info", 0) });
      store.dispatch({
        type: "message",
        message: live("domain.snapshot", 1),
      });
      store.dispatch({
        type: "message",
        message: strategyWith(
          2,
          okRivals([rival(1, { carNumber: "12", label: "#12" })]),
        ),
      });
    });
    renders.mockClear();
    act(() => {
      store.dispatch({
        type: "message",
        message: snapshotWith(3, { rpm: 8700 }),
      });
    });
    expect(renders).not.toHaveBeenCalled();
  });

  it("says the undercut takes the out-lap off the player and the overcut adds it to the car ahead", () => {
    const store = setup();
    feed(
      store,
      strategyWith(
        1,
        okRivals([rival(1)], {
          undercut: {
            status: "ok",
            targetCarIdx: 1,
            laps: 1,
            gainS: 2.2,
            intervalS: 1.5,
            deficitAfterS: -0.7,
            viable: true,
            smallestViableLaps: 1,
            sameLap: true,
            outLapPenaltyS: 0.4,
            marginS: 0.5,
            assumptions: ["equal_pit_loss", "out_lap_penalty_input"],
          },
          overcut: {
            status: "ok",
            targetCarIdx: 1,
            laps: 2,
            gainS: 0.8,
            intervalS: 1.5,
            deficitAfterS: 0.7,
            viable: false,
            smallestViableLaps: null,
            sameLap: true,
            outLapPenaltyS: 0.4,
            marginS: 0.5,
            assumptions: ["equal_pit_loss", "out_lap_penalty_input"],
          },
        }),
      ),
    );

    const opponents = table();
    expect(
      opponents.getByText(
        /Undercut: you pit this lap. The out-lap penalty is taken off your gain/,
      ),
    ).toBeTruthy();
    expect(
      opponents.getByText(
        /Overcut: you stay out. The out-lap penalty is added to the car ahead's out lap/,
      ),
    ).toBeTruthy();
  });

  it.each([
    [
      "en",
      "Opponents",
      "Experimental",
      /you pit this lap. No out-lap loss is included/,
      /you stay out. No out-lap loss is included for the car ahead/,
      /penalty is/,
    ],
    [
      "pt-BR",
      "Adversários",
      "Experimental",
      /você para nesta volta. Nenhuma perda na volta de saída está incluída/,
      /você permanece na pista. Nenhuma perda na volta de saída está incluída/,
      /penalidade/,
    ],
  ] as const)(
    "says a gain without a penalty has no out-lap loss in it, and labels calls experimental, in %s",
    (locale, region, label, undercutText, overcutText, penaltyText) => {
      const store = setup(locale);
      const call = {
        status: "ok",
        targetCarIdx: 1,
        laps: 1,
        gainS: 2.2,
        intervalS: 1.5,
        deficitAfterS: -0.7,
        viable: true,
        smallestViableLaps: 1,
        sameLap: true,
        outLapPenaltyS: 0,
        marginS: 0.5,
        assumptions: ["equal_pit_loss", "out_lap_penalty_input"],
      };
      feed(
        store,
        strategyWith(
          1,
          okRivals([rival(1)], { undercut: call, overcut: call }),
        ),
      );
      const opponents = table(region);
      expect(opponents.getByText(label)).toBeTruthy();
      expect(opponents.getByText(undercutText)).toBeTruthy();
      expect(opponents.getByText(overcutText)).toBeTruthy();
      expect(opponents.queryByText(penaltyText)).toBeNull();
    },
  );

  it.each([
    ["en", "Opponents", "No pit call under caution."],
    ["pt-BR", "Adversários", "Sem chamada de box sob bandeira amarela."],
  ] as const)(
    "says why a pit call is withheld in %s",
    (locale, region, text) => {
      const store = setup(locale);
      const undercut = {
        status: "insufficient_data",
        reason: "caution",
        targetCarIdx: 1,
      };
      feed(store, strategyWith(1, okRivals([rival(1)], { undercut })));
      expect(table(region).getByText(text)).toBeTruthy();
    },
  );

  it.each([
    [
      "en",
      "Opponents",
      "Last",
      "Best",
      "Pace",
      "1:32.400",
      "1:31.100",
      "1:31.000",
      "1:30.000",
    ],
    [
      "pt-BR",
      "Adversários",
      "Última",
      "Melhor",
      "Ritmo",
      "1:32,400",
      "1:31,100",
      "1:31,000",
      "1:30,000",
    ],
  ] as const)(
    "keeps last lap separate from pace in %s",
    (locale, region, lastHeader, bestHeader, paceHeader, last, best, rivalPace, playerPace) => {
      const store = setup(locale);
      act(() => {
        store.dispatch({ type: "message", message: live("session.info", 0) });
        store.dispatch({
          type: "message",
          message: snapshotWith(1, {
            lastLapSeconds: 92.4,
            bestLapSeconds: 91.1,
          }),
        });
      });
      feed(
        store,
        strategyWith(
          2,
          okRivals(
            [
              rival(1, {
                carNumber: "12",
                recentPaceS: 91,
              }),
            ],
            {
              player: standing(0, {
                classPosition: 2,
                overallPosition: 2,
                recentPaceS: 90,
              }),
            },
          ),
        ),
      );

      const opponents = table(region);
      const playerRow = opponents.getByText("PitCrew Dev").closest("tr");
      const rivalRow = opponents.getByText("P2 #12").closest("tr");
      expect(playerRow).toBeTruthy();
      expect(rivalRow).toBeTruthy();
      if (playerRow === null || rivalRow === null) {
        throw new Error("expected player and rival rows");
      }
      expect(cell(playerRow, lastHeader)).toBe(last);
      expect(cell(playerRow, bestHeader)).toBe(best);
      expect(cell(playerRow, paceHeader)).toBe(playerPace);
      expect(cell(rivalRow, lastHeader)).toBe("--:--.---");
      expect(cell(rivalRow, bestHeader)).toBe("--:--.---");
      expect(cell(rivalRow, paceHeader)).toBe(rivalPace);
    },
  );

  it.each([
    ["en", "Opponents", "Last", "Pace", "1:30.000"],
    ["pt-BR", "Adversários", "Última", "Ritmo", "1:30,000"],
  ] as const)(
    "does not put the player's pace in Last when last lap is missing in %s",
    (locale, region, lastHeader, paceHeader, playerPace) => {
      const store = setup(locale);
      act(() => {
        store.dispatch({ type: "message", message: live("session.info", 0) });
        store.dispatch({
          type: "message",
          message: snapshotWith(1, {
            lastLapSeconds: null,
            bestLapSeconds: null,
          }),
        });
      });
      feed(
        store,
        strategyWith(
          2,
          okRivals([rival(1, { carNumber: "12", recentPaceS: 91 })], {
            player: standing(0, {
              classPosition: 2,
              overallPosition: 2,
              recentPaceS: 90,
            }),
          }),
        ),
      );

      const playerRow = table(region).getByText("PitCrew Dev").closest("tr");
      expect(playerRow).toBeTruthy();
      if (playerRow === null) {
        throw new Error("expected player row");
      }
      expect(cell(playerRow, lastHeader)).toBe("--:--.---");
      expect(cell(playerRow, paceHeader)).toBe(playerPace);
    },
  );

  it("numbers a single-class field by class position, in that order", () => {
    // Car 1 passed car 2 since the line: the overall positions lag.
    const store = setup();
    feed(
      store,
      strategyWith(
        1,
        okRivals(
          [
            rival(1, { classPosition: 1, overallPosition: 2 }),
            rival(2, { classPosition: 2, overallPosition: 1 }),
          ],
          { player: standing(0, { classPosition: 3, overallPosition: 3 }) },
        ),
      ),
    );
    const rows = table().getAllByRole("row").slice(1);
    expect(rows.map((row) => cell(row, "Pos"))).toEqual(["1", "2", "3"]);
    expect(rows.map((row) => cell(row, "#")).slice(0, 2)).toEqual(["11", "12"]);
  });

  it("falls back to All when the selected class leaves the field", () => {
    const store = setup();
    act(() => {
      store.dispatch({ type: "message", message: live("session.info", 0) });
    });
    feed(
      store,
      strategyWith(
        1,
        okRivals([
          rival(1, { carClass: "GT3", carNumber: "12", label: "#12" }),
          rival(2, {
            carClass: "GT4",
            carNumber: "3",
            label: "#3",
            classPosition: 1,
            overallPosition: 3,
          }),
        ]),
      ),
    );
    fireEvent.click(table().getByRole("button", { name: "GT4" }));
    expect(table().queryByText("P2 #12")).toBeNull();

    feed(
      store,
      strategyWith(
        2,
        okRivals([
          rival(1, { carClass: "GT3", carNumber: "12", label: "#12" }),
        ]),
      ),
    );
    expect(table().getByText("P2 #12")).toBeTruthy();
    expect(table().getByText("PitCrew Dev")).toBeTruthy();
    expect(table().queryByText("No cars in this class.")).toBeNull();
  });
});

describe("OpponentsTable when strategy messages stop", () => {
  const NOW = Date.parse("2026-12-28T12:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function sent(seq: number, agoMs = 0): StrategyMessage {
    return {
      ...strategyWith(
        seq,
        okRivals([rival(1)], {
          undercut: {
            status: "ok",
            targetCarIdx: 1,
            laps: 1,
            gainS: 2.2,
            intervalS: 1.5,
            deficitAfterS: -0.7,
            viable: true,
            smallestViableLaps: 1,
            sameLap: true,
            outLapPenaltyS: 0.4,
            marginS: 0.5,
            assumptions: ["equal_pit_loss", "out_lap_penalty_input"],
          },
        }),
      ),
      sentAt: new Date(Date.now() - agoMs).toISOString(),
    };
  }

  it("marks a cached pit call stale, then recovers when a fresh one arrives", () => {
    const store = setup();
    feed(store, sent(1));
    expect(table().getByText(/Viable/)).toBeTruthy();
    expect(
      table().queryByText(/Gaps and pit calls may be out of date/),
    ).toBeNull();

    act(() => {
      vi.advanceTimersByTime(11_000);
    });
    expect(table().getByText(/Viable/)).toBeTruthy();
    expect(
      table().getByText(/Gaps and pit calls may be out of date/),
    ).toBeTruthy();

    feed(store, sent(2));
    expect(table().getByText(/Viable/)).toBeTruthy();
    expect(
      table().queryByText(/Gaps and pit calls may be out of date/),
    ).toBeNull();
  });

  it("keeps the table and the pit calls dimmed after the view ends", () => {
    const store = setup();
    feed(store, sent(1));
    act(() => {
      store.dispatch({ type: "ended", reason: "session_ended" });
    });
    expect(table().getByRole("table").className).toContain(
      "text-muted-foreground",
    );
    expect(table().getByText(/Viable/).className).toContain(
      "text-muted-foreground",
    );
  });

  it("marks the whole table old: notice above it and dimmed, until a fresh message", () => {
    const store = setup();
    feed(store, sent(1));
    const tableEl = table().getByRole("table");
    expect(tableEl.className).not.toContain("text-muted-foreground");

    act(() => {
      vi.advanceTimersByTime(11_000);
    });
    expect(tableEl.className).toContain("text-muted-foreground");
    const notice = table().getByText(/Gaps and pit calls may be out of date/);
    expect(
      notice.compareDocumentPosition(tableEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    feed(store, sent(2));
    expect(tableEl.className).not.toContain("text-muted-foreground");
  });
});
