"use client";

import { pointOnOutline } from "@pitcrew/core";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef } from "react";
import { otherDriverLabel } from "@/lib/live/drivers";
import { useNotLive } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import {
  selectLapDistPct,
  selectPlayerOwnName,
  selectSnapshotOpponents,
  selectTrackOutline,
} from "@/lib/live/selectors";
import {
  besideTrack,
  circleShape,
  outlineShape,
  type TrackShape,
} from "@/lib/live/track-shape";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

interface Track {
  shape: TrackShape;
  /** Pixels. */
  width: number;
}

interface MapCar {
  carIdx: number;
  lapDistPct: number;
  label: string;
  isPlayer: boolean;
  position: number | null;
}

const SIZE = 400;
const CIRCLE_RADIUS = SIZE * 0.31;
const CIRCLE_WIDTH = 40;
/** Narrow, so parts of the track that run close together stay apart. */
const OUTLINE_WIDTH = 12;
/** Room around a real outline for the longest label beside a car. */
const OUTLINE_MARGIN = 60;
/** The legend's words, in the bottom left corner. */
const LEGEND = { x: 48, y: SIZE - 26, halfWidth: 38, halfHeight: 16 };
/** With more cars than this, only the player is labelled. */
const MAX_LABELLED_CARS = 20;
const LABEL_LENGTH = 9;
const LABEL_GAP = 3;

/**
 * Live track map. The server sends the track's outline once this driver has
 * driven a clean lap of it. Until then the map is a circle, and says so. Cars
 * sit on either by lap-distance percentage: iRacing gives no other car's place
 * across the track. The canvas redraws from a ref when
 * positions change; React does not set state per frame, and the backing
 * store is not resized on every draw.
 */
export function TrackMap() {
  const t = useTranslations("trackMap");
  const glance = useTranslations("glance");
  const lapDistPct = useLive(selectLapDistPct);
  const playerName = useLive(selectPlayerOwnName);
  const opponents = useLive(selectSnapshotOpponents);
  const outline = useLive(selectTrackOutline);
  const track = useMemo(
    (): Track =>
      outline === null
        ? { shape: circleShape(SIZE, CIRCLE_RADIUS), width: CIRCLE_WIDTH }
        : {
            shape: outlineShape(outline, SIZE, OUTLINE_MARGIN),
            width: OUTLINE_WIDTH,
          },
    [outline],
  );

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
          track={track}
          cars={cars}
          youLabel={t("you")}
          othersLabel={t("others")}
          note={t(outline === null ? "schematic" : "outline")}
        />
      )}
    </Panel>
  );
}

function TrackCanvas({
  track,
  cars,
  youLabel,
  othersLabel,
  note,
}: {
  track: Track;
  cars: readonly MapCar[];
  youLabel: string;
  othersLabel: string;
  note: string;
}) {
  const t = useTranslations("trackMap");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dimmed = useNotLive();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    drawTrack(canvas, track, cars, youLabel, othersLabel);
  }, [track, cars, youLabel, othersLabel]);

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
      <p className="text-xs text-muted-foreground">{note}</p>
    </div>
  );
}

function drawTrack(
  canvas: HTMLCanvasElement,
  { shape, width }: Track,
  cars: readonly MapCar[],
  youLabel: string,
  othersLabel: string,
): void {
  const ctx = canvas.getContext("2d");
  if (ctx === null) {
    return;
  }
  const size = canvas.width;
  // Words outside the track sit on the card, which is light or dark.
  const textColor = getComputedStyle(canvas).color || "#737373";

  ctx.clearRect(0, 0, size, size);

  ctx.strokeStyle = "#444";
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.beginPath();
  for (const [index, [x, y]] of shape.entries()) {
    if (index === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.closePath();
  ctx.stroke();

  const [lineX, lineY] = pointOnOutline(shape, 0);
  const [mark] = besideTrack(
    shape,
    0,
    { halfWidth: 0, halfHeight: 0 },
    width / 2 + 5,
  );
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 3;
  ctx.setLineDash([5, 5]);
  ctx.beginPath();
  ctx.moveTo(mark.x, mark.y);
  ctx.lineTo(2 * lineX - mark.x, 2 * lineY - mark.y);
  ctx.stroke();
  ctx.setLineDash([]);

  const line = lineLabel({ shape, width });
  ctx.fillStyle = textColor;
  ctx.font = "bold 12px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(line.text, line.x, line.y);

  // The player last, so the pack never covers that dot.
  for (const car of [...cars].reverse()) {
    const [x, y] = pointOnOutline(shape, car.lapDistPct);
    ctx.beginPath();
    ctx.arc(x, y, car.isPlayer ? 8 : 6, 0, Math.PI * 2);
    ctx.fillStyle = car.isPlayer ? "#22c55e" : "#3b82f6";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = car.isPlayer ? 3 : 2;
    ctx.stroke();
  }

  ctx.fillStyle = textColor;
  for (const label of carLabels({ shape, width }, line, cars, youLabel)) {
    ctx.font = label.isPlayer ? "bold 11px monospace" : "bold 9px monospace";
    ctx.fillText(label.text, label.x, label.y);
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
  /** Center and half size, in canvas pixels. */
  x: number;
  y: number;
  halfWidth: number;
  halfHeight: number;
}

/**
 * Start/finish, on the side the cars' labels leave free, unless the track runs
 * there too.
 */
function lineLabel({ shape, width }: Track): CarLabel {
  const box = { halfWidth: 11, halfHeight: 6 };
  const [first, second] = besideTrack(shape, 0, box, width / 2 + 8);
  const { x, y } = second.room >= width / 2 ? second : first;
  return { text: "S/F", isPlayer: false, x, y, ...box };
}

/**
 * Labels just beside the track, next to their cars. The player comes first
 * and always has one. Another car's is left out where it would cover another
 * label or the track.
 */
function carLabels(
  { shape, width }: Track,
  line: CarLabel,
  cars: readonly MapCar[],
  youLabel: string,
): CarLabel[] {
  const placed: CarLabel[] = [];
  for (const car of cars) {
    if (!car.isPlayer && cars.length > MAX_LABELLED_CARS) {
      continue;
    }
    const text = car.isPlayer ? youLabel : car.label.slice(0, LABEL_LENGTH);
    // Monospace digits and letters are 0.6 em wide.
    const halfHeight = car.isPlayer ? 6 : 5;
    const halfWidth = (text.length * (car.isPlayer ? 11 : 9) * 0.6) / 2;
    const [{ x, y, room }] = besideTrack(
      shape,
      car.lapDistPct,
      { halfWidth, halfHeight },
      Math.max(width / 2, car.isPlayer ? 9 : 7) + LABEL_GAP,
    );
    if (!car.isPlayer && room < width / 2) {
      continue;
    }
    const label: CarLabel = {
      text,
      isPlayer: car.isPlayer,
      x,
      y,
      halfWidth,
      halfHeight,
    };
    const overlaps = [line, LEGEND, ...placed].some(
      (other) =>
        Math.abs(other.x - label.x) < other.halfWidth + halfWidth &&
        Math.abs(other.y - label.y) < other.halfHeight + halfHeight,
    );
    if (car.isPlayer || !overlaps) {
      placed.push(label);
    }
  }
  return placed;
}
