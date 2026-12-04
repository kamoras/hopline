"use client";

import type { Region } from "@/domain/region";
import type { FlightInfo, Trip } from "@/domain/trip";
import { formatDuration, formatTimeWithZone } from "@/lib/format";

const EMERGENCY: Record<string, string> = {
  general: "General emergency",
  lifeguard: "Medical priority (lifeguard)",
  minfuel: "Minimum fuel",
  nordo: "Lost radio contact",
  unlawful: "Unlawful interference",
  downed: "Aircraft downed",
};

const compass = (deg: number) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8];

function climb(fpm: number | undefined): string | undefined {
  if (fpm === undefined) return undefined;
  if (Math.abs(fpm) < 250) return "Level";
  return `${fpm > 0 ? "Climbing" : "Descending"} ${Math.abs(Math.round(fpm / 50) * 50).toLocaleString("en-US")} ft/min`;
}

/**
 * Everything an aircraft says about itself and where it is going: route with progress, an estimated arrival anywhere in the
 * world, the aircraft, and what it is doing right now. Only what was reported is shown.
 */
export function FlightFacts({ trip, flight, region, now }: { trip: Trip; flight: FlightInfo; region: Pick<Region, "timeZone">; now: number }) {
  const progress = flight.distanceLeftMi !== undefined && flight.distanceTotalMi ? Math.min(1, Math.max(0, 1 - flight.distanceLeftMi / flight.distanceTotalMi)) : undefined;
  const pos = trip.position;
  const facts: [string, string | undefined][] = [
    ["Aircraft", flight.aircraftName ?? flight.aircraftType],
    ["Tail number", flight.registration],
    ["Altitude", pos?.altitudeFt !== undefined ? `${pos.altitudeFt.toLocaleString("en-US")} ft` : undefined],
    ["Vertical", climb(flight.verticalRateFpm)],
    ["Autopilot set to", flight.selectedAltitudeFt !== undefined ? `${flight.selectedAltitudeFt.toLocaleString("en-US")} ft` : undefined],
    ["Ground speed", flight.groundSpeedKt !== undefined ? `${Math.round(flight.groundSpeedKt * 1.15078)} mph (${flight.groundSpeedKt} kt)` : undefined],
    ["Airspeed", flight.trueAirspeedKt !== undefined ? `${flight.trueAirspeedKt} kt${flight.mach !== undefined ? ` · Mach ${flight.mach.toFixed(2)}` : ""}` : flight.mach !== undefined ? `Mach ${flight.mach.toFixed(2)}` : undefined],
    ["Heading", pos?.heading !== undefined ? `${Math.round(pos.heading)}° ${compass(pos.heading)}` : undefined],
    ["Wind", flight.windKt !== undefined && flight.windFromDeg !== undefined ? `${flight.windKt} kt from ${compass(flight.windFromDeg)}` : undefined],
    ["Outside air", flight.outsideTempC !== undefined ? `${flight.outsideTempC} °C` : undefined],
    ["Squawk", flight.squawk],
  ];
  const shown = facts.filter((f): f is [string, string] => f[1] !== undefined);

  return (
    <section aria-label="Flight details" className="space-y-3">
      {flight.emergency && (
        <p role="status" className="rounded-xl bg-bad-bg px-3 py-2 text-sm font-semibold text-bad">
          Emergency declared: {EMERGENCY[flight.emergency] ?? flight.emergency}
        </p>
      )}
      {(flight.from || flight.to) && (
        <div className="rounded-2xl bg-surface-2 p-4">
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0">
              <div className="text-2xl font-bold tracking-tight tabular">{flight.from?.code ?? "?"}</div>
              <div className="truncate text-xs text-muted">{flight.from?.city ?? "Origin unknown"}</div>
            </div>
            <div aria-hidden className="text-muted">✈</div>
            <div className="min-w-0 text-right">
              <div className="text-2xl font-bold tracking-tight tabular">{flight.to?.code ?? "?"}</div>
              <div className="truncate text-xs text-muted">{flight.to?.city ?? "Destination unknown"}</div>
            </div>
          </div>
          {progress !== undefined && (
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-line" aria-hidden>
              <div className="h-full rounded-full bg-accent" style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
          )}
          {flight.eta !== undefined && flight.to && (
            <p className="mt-3 text-sm">
              <span className="font-semibold">Lands about {formatTimeWithZone(flight.eta, region.timeZone)}</span>
              <span className="text-muted"> · in {formatDuration(flight.eta - now)}</span>
            </p>
          )}
          {flight.distanceLeftMi !== undefined && (
            <p className="text-xs text-muted">
              {flight.distanceLeftMi.toLocaleString("en-US")} mi to go{flight.distanceTotalMi ? ` of ${flight.distanceTotalMi.toLocaleString("en-US")}` : ""} · estimated from its position and speed
            </p>
          )}
        </div>
      )}
      {shown.length > 0 && (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          {shown.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted">{label}</dt>
              <dd className="truncate font-medium tabular">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
