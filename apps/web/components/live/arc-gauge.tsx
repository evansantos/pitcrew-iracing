"use client";

import { useEffect, useRef } from "react";
import { dialFraction } from "@/lib/live/dashboard";

export interface ArcZone {
  /** 0 to 1 along the dial. */
  from: number;
  to: number;
  tone: "warn" | "danger";
}

export interface ArcGaugeProps {
  value: number;
  max: number;
  /** Visible label and the meter's accessible name. */
  label: string;
  /** The value as it should read, already formatted. */
  valueText: string;
  unit: string;
  zones?: readonly ArcZone[];
}

const START = 0.75 * Math.PI;
const SWEEP = 1.5 * Math.PI;
const STIFFNESS = 180;
const DAMPING = 24;
const SETTLED = 0.0005;

interface Needle {
  position: number;
  velocity: number;
  target: number;
  frame: number | null;
  last: number | null;
}

/**
 * A 270° dial. React renders the number and the accessible meter; the canvas
 * only draws the arc and the needle.
 *
 * Nothing here sets React state per frame: the needle's spring lives in a ref
 * and a requestAnimationFrame loop runs only while it is moving. The canvas
 * backing store is resized by a ResizeObserver when its box changes, never on
 * render, so a 20 Hz stream costs one React render per changed value and one
 * cheap redraw per animation frame.
 */
export function ArcGauge({
  value,
  max,
  label,
  valueText,
  unit,
  zones = [],
}: ArcGaugeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const needleRef = useRef<Needle>({
    position: 0,
    velocity: 0,
    target: 0,
    frame: null,
    last: null,
  });
  const zonesRef = useRef(zones);
  const drawRef = useRef<() => void>(() => {});
  const kickRef = useRef<() => void>(() => {});

  useEffect(() => {
    zonesRef.current = zones;
    drawRef.current();
  }, [zones]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const context = safeContext(canvas);
    const needle = needleRef.current;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let colors = readColors(canvas);

    const draw = () => {
      if (context !== null) {
        paint(context, canvas, needle.position, zonesRef.current, colors);
      }
    };
    drawRef.current = draw;

    const step = (now: number) => {
      const dt =
        needle.last === null
          ? 1 / 60
          : Math.min((now - needle.last) / 1000, 1 / 30);
      needle.last = now;
      const force =
        STIFFNESS * (needle.target - needle.position) -
        DAMPING * needle.velocity;
      needle.velocity += force * dt;
      needle.position += needle.velocity * dt;
      const settled =
        Math.abs(needle.target - needle.position) < SETTLED &&
        Math.abs(needle.velocity) < SETTLED;
      if (settled) {
        needle.position = needle.target;
        needle.velocity = 0;
      }
      draw();
      needle.frame = settled ? null : requestAnimationFrame(step);
      if (settled) {
        needle.last = null;
      }
    };

    kickRef.current = () => {
      if (reduceMotion || typeof requestAnimationFrame !== "function") {
        needle.position = needle.target;
        needle.velocity = 0;
        draw();
        return;
      }
      if (needle.frame === null) {
        needle.frame = requestAnimationFrame(step);
      }
    };

    const resize = () => {
      const ratio = window.devicePixelRatio || 1;
      const width = Math.round(canvas.clientWidth * ratio);
      const height = Math.round(canvas.clientHeight * ratio);
      if (
        width > 0 &&
        height > 0 &&
        (canvas.width !== width || canvas.height !== height)
      ) {
        canvas.width = width;
        canvas.height = height;
        colors = readColors(canvas);
      }
      draw();
    };
    resize();
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);
    kickRef.current();

    return () => {
      observer?.disconnect();
      if (needle.frame !== null) {
        cancelAnimationFrame(needle.frame);
        needle.frame = null;
      }
      needle.last = null;
      drawRef.current = () => {};
      kickRef.current = () => {};
    };
  }, []);

  const fraction = dialFraction(value, max);
  useEffect(() => {
    needleRef.current.target = fraction;
    kickRef.current();
  }, [fraction]);

  return (
    <div className="relative mx-auto aspect-square w-full max-w-44">
      {/* The native meter is what assistive tech reads; the dial is a picture of it. */}
      <meter
        className="sr-only"
        aria-label={label}
        aria-valuetext={`${valueText} ${unit}`}
        min={0}
        max={max}
        value={Math.min(max, Math.max(0, value))}
      />
      <canvas
        ref={canvasRef}
        aria-hidden
        className="absolute inset-0 size-full"
      />
      <div
        aria-hidden
        className="absolute inset-0 flex flex-col items-center justify-center pt-4"
      >
        <span className="text-3xl font-semibold tabular-nums">{valueText}</span>
        <span className="text-xs text-muted-foreground">{unit}</span>
        <span className="mt-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {label}
        </span>
      </div>
    </div>
  );
}

interface Colors {
  track: string;
  tick: string;
  needle: string;
  warn: string;
  danger: string;
}

function readColors(canvas: HTMLCanvasElement): Colors {
  const style = getComputedStyle(canvas);
  const pick = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;
  return {
    track: pick("--muted", "#e5e5e5"),
    tick: pick("--muted-foreground", "#737373"),
    needle: pick("--foreground", "#171717"),
    warn: "#eab308",
    danger: pick("--destructive", "#dc2626"),
  };
}

function safeContext(
  canvas: HTMLCanvasElement,
): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}

function paint(
  context: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  position: number,
  zones: readonly ArcZone[],
  colors: Colors,
) {
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  const size = Math.min(width, height);
  const cx = width / 2;
  const cy = height / 2;
  const line = size * 0.06;
  const radius = size / 2 - line * 1.2;

  context.lineCap = "round";
  context.lineWidth = line;
  context.strokeStyle = colors.track;
  context.beginPath();
  context.arc(cx, cy, radius, START, START + SWEEP);
  context.stroke();

  context.lineCap = "butt";
  for (const zone of zones) {
    context.strokeStyle = zone.tone === "danger" ? colors.danger : colors.warn;
    context.beginPath();
    context.arc(
      cx,
      cy,
      radius,
      START + SWEEP * zone.from,
      START + SWEEP * zone.to,
    );
    context.stroke();
  }

  context.strokeStyle = colors.tick;
  context.lineWidth = Math.max(1, size * 0.01);
  for (let i = 0; i <= 10; i += 1) {
    const angle = START + (SWEEP * i) / 10;
    const inner = radius - line * (i % 5 === 0 ? 1.6 : 1.1);
    context.beginPath();
    context.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
    context.lineTo(
      cx + Math.cos(angle) * (radius - line * 0.6),
      cy + Math.sin(angle) * (radius - line * 0.6),
    );
    context.stroke();
  }

  const angle = START + SWEEP * Math.min(1, Math.max(0, position));
  context.strokeStyle = colors.needle;
  context.lineWidth = Math.max(2, size * 0.02);
  context.lineCap = "round";
  // A pointer at the rim, so the needle never crosses the number in the middle.
  const inner = radius - line * 2.6;
  const outer = radius + line * 0.5;
  context.beginPath();
  context.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
  context.lineTo(cx + Math.cos(angle) * outer, cy + Math.sin(angle) * outer);
  context.stroke();
}
