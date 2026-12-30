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
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION, snapshotWith } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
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

function setup() {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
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

function table() {
  return within(screen.getByRole("region", { name: "Opponents" }));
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
});
