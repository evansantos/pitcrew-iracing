// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { UplotChart } from "./uplot-chart";

/**
 * The real uPlot, so the test sees the DOM it builds. jsdom has no canvas,
 * so the 2D context and Path2D are stand-ins that draw nothing.
 */
beforeAll(() => {
  const noop = () => {};
  const context = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === "measureText" ? () => ({ width: 10 }) : noop,
      set: () => true,
    },
  );
  HTMLCanvasElement.prototype.getContext = (() =>
    context) as unknown as HTMLCanvasElement["getContext"];
  globalThis.Path2D = class {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: a no-op stand-in for every Path2D method
      return new Proxy(this, { get: () => noop });
    }
  } as unknown as typeof Path2D;
});

afterEach(() => {
  cleanup();
});

const OPTIONS = {
  scales: { x: { time: false } },
  series: [{ label: "Lap distance" }, { label: "Lap 3 speed (km/h)" }],
};

describe("UplotChart", () => {
  it("names the plot as an image and keeps the legend readable", () => {
    render(
      <UplotChart
        options={OPTIONS}
        data={[
          [0, 0.5, 1],
          [100, 150, 120],
        ]}
        markerX={null}
        height={160}
        label="Speed against lap distance"
      />,
    );
    const plot = screen.getByRole("img", {
      name: "Speed against lap distance",
    });
    expect(plot.querySelector("canvas")).not.toBeNull();

    // An image's children are hidden from screen readers, so the legend
    // must sit outside it.
    const legend = screen.getByRole("table");
    expect(plot.contains(legend)).toBe(false);
    expect(legend.closest('[role="img"]')).toBeNull();
    expect(within(legend).getByText("Lap 3 speed (km/h)")).toBeTruthy();
    expect(within(legend).getByText("Lap distance")).toBeTruthy();
  });

  it("removes the legend with the chart", () => {
    const { unmount, container } = render(
      <UplotChart
        options={OPTIONS}
        data={[
          [0, 1],
          [100, 120],
        ]}
        markerX={null}
        height={160}
        label="Speed against lap distance"
      />,
    );
    expect(screen.getByRole("table")).toBeTruthy();
    unmount();
    expect(container.querySelector("table")).toBeNull();
  });
});
