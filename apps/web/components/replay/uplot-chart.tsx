"use client";

import { useEffect, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";

/** Narrowest width a chart is drawn at, in CSS pixels. */
const MIN_WIDTH = 240;

const MARKER_COLOR = "#f59e0b";
const GRID_COLOR = "rgba(128, 128, 128, 0.2)";

export interface UplotChartProps {
  /**
   * Everything but the size. A new object rebuilds the chart, so memoize it.
   * Axes without a stroke take the text color of the page.
   */
  options: Omit<uPlot.Options, "width" | "height">;
  data: uPlot.AlignedData;
  /** Where to draw the scrub line, in x-axis units. Null draws none. */
  markerX: number | null;
  height: number;
  /** What the chart shows, for screen readers. Names the plot area. */
  label: string;
}

/**
 * A uPlot chart. uPlot draws on a canvas it adds itself, so it is created in
 * an effect after mount and destroyed on unmount. Data and the scrub line
 * update the existing chart; only new options rebuild it.
 *
 * The plot area is one image with `label` as its name. uPlot's legend is
 * moved out of it, below the plot, because screen readers skip everything
 * inside an image and the legend names the series and their values.
 */
export function UplotChart({
  options,
  data,
  markerX,
  height,
  label,
}: UplotChartProps) {
  const container = useRef<HTMLDivElement>(null);
  const legendSlot = useRef<HTMLDivElement>(null);
  const chart = useRef<uPlot | null>(null);
  const latestData = useRef(data);
  const marker = useRef(markerX);

  useEffect(() => {
    const element = container.current;
    if (element === null) {
      return;
    }
    const ink = getComputedStyle(element).color || "#666";
    const plot = new uPlot(
      {
        ...options,
        axes: options.axes?.map((axis) => ({
          stroke: ink,
          grid: { stroke: GRID_COLOR, width: 1 },
          ticks: { stroke: GRID_COLOR, width: 1 },
          ...axis,
        })),
        plugins: [
          ...(options.plugins ?? []),
          markerPlugin(() => marker.current),
        ],
        legend: {
          ...options.legend,
          mount: (_plot, legend) => {
            legendSlot.current?.append(legend);
          },
        },
        width: widthOf(element),
        height,
      },
      latestData.current,
      element,
    );
    chart.current = plot;

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (plot.width !== widthOf(element)) {
          plot.setSize({ width: widthOf(element), height });
        }
      });
      observer.observe(element);
    }
    return () => {
      observer?.disconnect();
      plot.destroy();
      chart.current = null;
    };
  }, [options, height]);

  useEffect(() => {
    if (latestData.current === data) {
      return;
    }
    latestData.current = data;
    chart.current?.setData(data);
  }, [data]);

  useEffect(() => {
    marker.current = markerX;
    chart.current?.redraw(false, false);
  }, [markerX]);

  return (
    <div className="w-full min-w-0 text-muted-foreground">
      <div ref={container} role="img" aria-label={label} />
      <div ref={legendSlot} />
    </div>
  );
}

function widthOf(element: HTMLElement): number {
  return Math.max(Math.floor(element.clientWidth), MIN_WIDTH);
}

/** Draws a vertical line at the scrub position after each redraw. */
function markerPlugin(read: () => number | null): uPlot.Plugin {
  return {
    hooks: {
      draw: [
        (plot) => {
          const x = read();
          if (x === null) {
            return;
          }
          const left = plot.valToPos(x, "x", true);
          const { ctx, bbox } = plot;
          if (
            !Number.isFinite(left) ||
            left < bbox.left ||
            left > bbox.left + bbox.width
          ) {
            return;
          }
          ctx.save();
          ctx.strokeStyle = MARKER_COLOR;
          ctx.lineWidth = Math.max(1, Math.round(devicePixelRatio * 1.5));
          ctx.beginPath();
          ctx.moveTo(left, bbox.top);
          ctx.lineTo(left, bbox.top + bbox.height);
          ctx.stroke();
          ctx.restore();
        },
      ],
    },
  };
}
