"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef } from "react";
import { otherDriverLabel } from "@/lib/live/drivers";
import { useLive } from "@/lib/live/provider";
import {
  selectLapDistPct,
  selectPlayerOwnName,
  selectSnapshotOpponents,
} from "@/lib/live/selectors";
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
        className="h-auto max-w-full"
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
  const trackRadius = size * 0.35;

  ctx.clearRect(0, 0, size, size);

  ctx.strokeStyle = "#444";
  ctx.lineWidth = 40;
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

  ctx.fillStyle = "#fff";
  ctx.font = "bold 12px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("S/F", centerX, centerY - trackRadius - 15);

  for (const car of cars) {
    const angle = START_ANGLE + car.lapDistPct * Math.PI * 2;
    const x = centerX + Math.cos(angle) * trackRadius;
    const y = centerY + Math.sin(angle) * trackRadius;
    const radius = car.isPlayer ? 8 : 6;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = car.isPlayer ? "#22c55e" : "#3b82f6";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = car.isPlayer ? 3 : 2;
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.font = car.isPlayer ? "bold 11px sans-serif" : "bold 9px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(car.isPlayer ? youLabel : car.label.slice(0, 6), x, y);
  }

  ctx.textAlign = "left";
  ctx.font = "11px sans-serif";
  ctx.fillStyle = "#22c55e";
  ctx.beginPath();
  ctx.arc(15, size - 35, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.fillText(youLabel, 25, size - 32);
  ctx.fillStyle = "#3b82f6";
  ctx.beginPath();
  ctx.arc(15, size - 18, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.fillText(othersLabel, 25, size - 15);
}
