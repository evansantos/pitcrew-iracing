"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef } from "react";
import { otherDriverLabel } from "@/lib/live/drivers";
import { useNotLive } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import {
  selectLapDistPct,
  selectPlayerOwnName,
  selectSnapshotOpponents,
} from "@/lib/live/selectors";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

interface MapCar {
  carIdx: number;
  lapDistPct: number;
  label: string;
  isPlayer: boolean;
  position: number | null;
}

const SIZE = 400;
const START_ANGLE = -Math.PI / 2;
const TRACK_RADIUS = SIZE * 0.31;
const TRACK_WIDTH = 40;
/** With more cars than this, only the player is labelled. */
const MAX_LABELLED_CARS = 20;
const LABEL_LENGTH = 9;
const LABEL_GAP = 3;

/**
 * Live schematic oval. Cars sit on the circle by lap-distance percentage;
 * this is not the real circuit geometry. The canvas redraws from a ref when
 * positions change; React does not set state per frame, and the backing
 * store is not resized on every draw.
 */
export function TrackMap() {
  const t = useTranslations("trackMap");
  const glance = useTranslations("glance");
  const lapDistPct = useLive(selectLapDistPct);
  const playerName = useLive(selectPlayerOwnName);
  const opponents = useLive(selectSnapshotOpponents);

  const cars = useMemo((): MapCar[] | null => {
    if (lapDistPct === null || opponents === null) {
      return null;
    }
    const mapped: MapCar[] = [
      {
        carIdx: -1,
        lapDistPct,
        label: playerName ?? t("you"),
        isPlayer: true,
        position: null,
      },
    ];
    for (const car of opponents) {
      mapped.push({
        carIdx: car.carIdx,
        lapDistPct: car.lapDistPct,
        label: otherDriverLabel(car, (carIdx) => glance("driver", { carIdx })),
        isPlayer: false,
        position: car.position,
      });
    }
    return mapped;
  }, [lapDistPct, opponents, playerName, t, glance]);

  return (
    <Panel title={t("title")}>
      {cars === null ? (
        <p className="flex h-[400px] items-center justify-center text-sm text-muted-foreground">
          {t("waiting")}
        </p>
      ) : (
        <TrackCanvas
          cars={cars}
          youLabel={t("you")}
          othersLabel={t("others")}
          schematic={t("schematic")}
        />
      )}
    </Panel>
  );
}

function TrackCanvas({
  cars,
  youLabel,
  othersLabel,
  schematic,
}: {
  cars: readonly MapCar[];
  youLabel: string;
  othersLabel: string;
  schematic: string;
}) {
  const t = useTranslations("trackMap");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dimmed = useNotLive();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    drawTrack(canvas, cars, youLabel, othersLabel);
  }, [cars, youLabel, othersLabel]);

  return (
    <div className="flex flex-col items-center gap-3">
      <canvas
        ref={canvasRef}
        width={SIZE}
        height={SIZE}
        className={cn(
          "h-auto max-w-full text-foreground",
          dimmed && "opacity-60 grayscale",
        )}
        role="img"
        aria-label={`${youLabel}, ${othersLabel}`}
      />
      <ul className="sr-only">
        {cars.map((car) => (
          <li key={car.carIdx}>
            {car.label}
            {car.position !== null ? ` P${car.position}` : ""}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        {youLabel} · {othersLabel} · {t("cars", { count: cars.length })}
      </p>
      <p className="text-xs text-muted-foreground">{schematic}</p>
    </div>
  );
}

function drawTrack(
  canvas: HTMLCanvasElement,
  cars: readonly MapCar[],
  youLabel: string,
  othersLabel: string,
): void {
  const ctx = canvas.getContext("2d");
  if (ctx === null) {
    return;
  }
  const size = canvas.width;
  const centerX = size / 2;
  const centerY = size / 2;
  const trackRadius = TRACK_RADIUS;
  // Words outside the track sit on the card, which is light or dark.
  const textColor = getComputedStyle(canvas).color || "#737373";

  ctx.clearRect(0, 0, size, size);

  ctx.strokeStyle = "#444";
  ctx.lineWidth = TRACK_WIDTH;
  ctx.beginPath();
  ctx.arc(centerX, centerY, trackRadius, 0, Math.PI * 2);
  ctx.stroke();

  const startX = centerX + Math.cos(START_ANGLE) * (trackRadius - 25);
  const startY = centerY + Math.sin(START_ANGLE) * (trackRadius - 25);
  const endX = centerX + Math.cos(START_ANGLE) * (trackRadius + 25);
  const endY = centerY + Math.sin(START_ANGLE) * (trackRadius + 25);
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 3;
  ctx.setLineDash([5, 5]);
  ctx.beginPath();
  ctx.moveTo(startX, startY);
  ctx.lineTo(endX, endY);
  ctx.stroke();
  ctx.setLineDash([]);

  // Inside the ring, so it never meets a car's label.
  ctx.fillStyle = textColor;
  ctx.font = "bold 12px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("S/F", centerX, centerY - trackRadius + TRACK_WIDTH / 2 + 15);

  // The player last, so the pack never covers that dot.
  for (const car of [...cars].reverse()) {
    const angle = START_ANGLE + car.lapDistPct * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(
      centerX + Math.cos(angle) * trackRadius,
      centerY + Math.sin(angle) * trackRadius,
      car.isPlayer ? 8 : 6,
      0,
      Math.PI * 2,
    );
    ctx.fillStyle = car.isPlayer ? "#22c55e" : "#3b82f6";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = car.isPlayer ? 3 : 2;
    ctx.stroke();
  }

  ctx.fillStyle = textColor;
  for (const label of carLabels(cars, youLabel)) {
    ctx.font = label.isPlayer ? "bold 11px monospace" : "bold 9px monospace";
    ctx.fillText(label.text, centerX + label.x, centerY + label.y);
  }

  ctx.textAlign = "left";
  ctx.font = "11px sans-serif";
  for (const [color, text, y] of [
    ["#22c55e", youLabel, size - 35],
    ["#3b82f6", othersLabel, size - 18],
  ] as const) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(15, y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = textColor;
    ctx.fillText(text, 25, y);
  }
}

interface CarLabel {
  text: string;
  isPlayer: boolean;
  /** Center and half size, from the middle of the ring. */
  x: number;
  y: number;
  halfWidth: number;
  halfHeight: number;
}

/**
 * Labels just outside the ring, next to their cars. The player comes first
 * and always has one. Another car's is left out where it would overlap.
 */
function carLabels(cars: readonly MapCar[], youLabel: string): CarLabel[] {
  const placed: CarLabel[] = [];
  for (const car of cars) {
    if (!car.isPlayer && cars.length > MAX_LABELLED_CARS) {
      continue;
    }
    const text = car.isPlayer ? youLabel : car.label.slice(0, LABEL_LENGTH);
    // Monospace digits and letters are 0.6 em wide.
    const halfHeight = car.isPlayer ? 6 : 5;
    const halfWidth = (text.length * (car.isPlayer ? 11 : 9) * 0.6) / 2;
    const angle = START_ANGLE + car.lapDistPct * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const distance =
      TRACK_RADIUS +
      TRACK_WIDTH / 2 +
      LABEL_GAP +
      Math.abs(cos) * halfWidth +
      Math.abs(sin) * halfHeight;
    const label: CarLabel = {
      text,
      isPlayer: car.isPlayer,
      x: cos * distance,
      y: sin * distance,
      halfWidth,
      halfHeight,
    };
    const overlaps = placed.some(
      (other) =>
        Math.abs(other.x - label.x) < other.halfWidth + halfWidth &&
        Math.abs(other.y - label.y) < other.halfHeight + halfHeight,
    );
    if (!overlaps) {
      placed.push(label);
    }
  }
  return placed;
}
