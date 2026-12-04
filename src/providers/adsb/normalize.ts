import type { Arrival } from "@/domain/arrival";
import type { Region } from "@/domain/region";
import { inBounds } from "@/domain/region";
import type { Diagnostics, FlightAirport, FlightInfo, StopCall, Trip } from "@/domain/trip";
import { bearing, distanceMiles, type LatLon } from "@/lib/geo";
import type { MotionLeg } from "@/lib/motion";
import { finalizeTrip } from "../finalize";
import type { Airport } from "./airports";
import { aircraftName } from "./aircraft-types";
import { carrierOf } from "./carriers";
import { cachedRoute, routeEnds, type RouteAirport } from "./routes";

export const ADSB_ID = "adsb";

const KNOT_MPS = 0.514444;
const MPH_PER_KNOT = 1.15078;
const NM_PER_MILE = 0.868976;
/** The map extends each plane along its heading for this long past the data, so it keeps flying between refreshes. */
const GLIDE_MS = 25_000;
/** A position older than this is a plane we have lost, not one to draw. */
const MAX_AGE_S = 45;
/** Airline callsigns are a three-letter code and a number ("DAL1283"); the rest is general aviation and military. */
const AIRLINE_CALLSIGN = /^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/;
/** Arrivals further out than this are not "due" yet. */
const ARRIVALS_HORIZON_MS = 60 * 60_000;
const ARRIVALS_MAX = 60;

/** One aircraft as adsb.lol (readsb) reports it; only the fields we use. */
export interface Aircraft {
  hex: string;
  flight?: string;
  t?: string;
  lat?: number;
  lon?: number;
  /** Feet, or "ground". */
  alt_baro?: number | "ground";
  /** Knots. */
  gs?: number;
  /** Degrees; the direction of travel. */
  track?: number;
  /** Feet per minute. */
  baro_rate?: number;
  geom_rate?: number;
  /** Seconds since the position was last updated. */
  seen_pos?: number;
  /** Registration (tail number). */
  r?: string;
  squawk?: string;
  emergency?: string;
  /** The altitude set on the autopilot, feet. */
  nav_altitude_mcp?: number;
  mach?: number;
  /** True airspeed, knots. */
  tas?: number;
  /** Wind direction (from) and speed (knots), and outside air temperature (Celsius), where the aircraft reports them. */
  wd?: number;
  ws?: number;
  oat?: number;
}

type Phase = { kind: "arriving" | "departing"; airport: Airport; nm: number } | { kind: "overflying" };

const angleDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
const nm = (a: LatLon, b: LatLon) => distanceMiles(a, b) * NM_PER_MILE;

/**
 * What a flight is doing relative to the airports we cover. ADS-B carries no route, so this is inferred from
 * the physics: descending toward an airport is arriving there; climbing away from one close to it just left it.
 */
export function classify(ac: Required<Pick<Aircraft, "lat" | "lon" | "track">> & Aircraft, airports: readonly Airport[]): Phase {
  const alt = typeof ac.alt_baro === "number" ? ac.alt_baro : 0;
  const rate = ac.baro_rate ?? ac.geom_rate ?? 0;
  let best: Phase | undefined;
  for (const airport of airports) {
    const distance = nm(ac, airport);
    const toward = angleDiff(bearing(ac, airport), ac.track);
    const away = angleDiff(bearing(airport, ac), ac.track);
    const descending = rate < -200 || (alt < 4000 && rate <= 0);
    // A plane can only be landing here if it is low enough to get down in the distance left: about 300 ft per
    // nautical mile (a three-degree glide) plus some margin. One flying past a small airport on the way to a
    // bigger one is still too high for the small one.
    const canLand = alt <= 350 * distance + 2500;
    if (alt < 18_000 && descending && canLand && toward < 35 && distance < 60 && (!best || best.kind !== "arriving" || distance < best.nm)) {
      best = { kind: "arriving", airport, nm: distance };
    } else if (!best && alt < 12_000 && rate > 300 && away < 45 && distance < 40) {
      best = { kind: "departing", airport, nm: distance };
    }
  }
  return best ?? { kind: "overflying" };
}

/** `meters` from `from` along `heading` degrees (flat-earth, fine over the few km of a glide). */
function advance(from: LatLon, heading: number, meters: number): LatLon {
  const rad = (heading * Math.PI) / 180;
  return {
    lat: from.lat + (meters * Math.cos(rad)) / 110_540,
    lon: from.lon + (meters * Math.sin(rad)) / (111_320 * Math.cos((from.lat * Math.PI) / 180)),
  };
}

export interface FlightsInput {
  aircraft: readonly Aircraft[];
  airports: readonly Airport[];
  region: Region;
  now: number;
  diag?: Diagnostics;
}

const bump = (d: Diagnostics | undefined, key: string) => {
  if (d) d[key] = Number(d[key] ?? 0) + 1;
};

interface Flight {
  ac: Aircraft & { lat: number; lon: number; track: number; gs: number };
  callsign: string;
  phase: Phase;
}

/** The airline flights worth showing: in the air, reporting a fresh position, inside the region. */
function airborneFlights({ aircraft, airports, region, diag }: FlightsInput): Flight[] {
  const out: Flight[] = [];
  for (const ac of aircraft) {
    bump(diag, "aircraft");
    const callsign = (ac.flight ?? "").trim();
    if (!AIRLINE_CALLSIGN.test(callsign)) continue;
    if (ac.alt_baro === "ground" || ac.lat === undefined || ac.lon === undefined || ac.track === undefined || !ac.gs) continue;
    if ((ac.seen_pos ?? 0) > MAX_AGE_S) {
      bump(diag, "stale");
      continue;
    }
    if (!inBounds(region, ac.lat, ac.lon)) continue;
    const typed = ac as Flight["ac"];
    out.push({ ac: typed, callsign, phase: classify(typed, airports) });
  }
  return out;
}

/** Extra time for the descent and approach, when the flight is still a way out: planes slow down well before landing. */
const APPROACH_MS = 4 * 60_000;

/**
 * When a flight should reach an airport: the great-circle distance left at its current ground speed, plus the approach when
 * it is still cruising some way out. An estimate from physics; there is no schedule in ADS-B.
 */
export function estimateArrival(nmLeft: number, groundSpeedKt: number, altitudeFt: number | undefined, now: number): number {
  const cruise = (nmLeft / Math.max(groundSpeedKt, 60)) * 3_600_000;
  return Math.round(now + cruise + (nmLeft > 30 && (altitudeFt ?? 0) > 10_000 ? APPROACH_MS : 0));
}

const asFlightAirport = (a: RouteAirport): FlightAirport => ({ code: a.iata, name: a.name, city: a.city, lat: a.lat, lon: a.lon });
const ourAirport = (a: Airport): FlightAirport => ({ code: a.code, name: a.name, city: a.name, lat: a.lat, lon: a.lon });

interface Bound {
  from?: FlightAirport;
  to?: FlightAirport;
  /** When it should arrive at `to`; absent when the plane is not pointed at it (a route that does not match what it is doing). */
  eta?: number;
  nmLeft?: number;
}

/**
 * Where a flight is going and when it should get there, for any airport in the world its route names (not only the ones on
 * the map): the route's far end when the plane is pointed at it, else the airport on the map it is descending into.
 */
export function boundFor(flight: Flight, now: number): Bound {
  const { ac, callsign, phase } = flight;
  const at: LatLon = { lat: ac.lat, lon: ac.lon };
  const alt = typeof ac.alt_baro === "number" ? ac.alt_baro : undefined;
  const known = cachedRoute(callsign, now);
  const ends = known ? routeEnds(known, at, ac.track) : undefined;
  if (ends) {
    const to = asFlightAirport(ends.to);
    const from = asFlightAirport(ends.from);
    const nmLeft = nm(at, to);
    // A route can be stale (a flight number reused); only time an arrival the plane is actually flying toward.
    const pointed = nmLeft < 15 || angleDiff(bearing(at, to), ac.track) < 100;
    return { from, to, nmLeft, eta: pointed ? estimateArrival(nmLeft, ac.gs, alt, now) : undefined };
  }
  if (phase.kind === "arriving") return { to: ourAirport(phase.airport), nmLeft: phase.nm, eta: estimateArrival(phase.nm, ac.gs, alt, now) };
  if (phase.kind === "departing") return { from: ourAirport(phase.airport) };
  return {};
}

/** What the aircraft reports about itself, plus where it is going: the details in its drawer. */
function flightInfo(flight: Flight, bound: Bound): FlightInfo {
  const { ac, callsign } = flight;
  const emergency = ac.emergency && ac.emergency !== "none" ? ac.emergency : undefined;
  const round = (n: number | undefined, places = 0) => (n === undefined ? undefined : Math.round(n * 10 ** places) / 10 ** places);
  const info: FlightInfo = {
    airline: carrierOf(callsign).name,
    registration: ac.r?.trim() || undefined,
    aircraftType: ac.t,
    aircraftName: aircraftName(ac.t),
    from: bound.from,
    to: bound.to,
    distanceLeftMi: bound.nmLeft !== undefined ? Math.round(bound.nmLeft / NM_PER_MILE) : undefined,
    distanceTotalMi: bound.from && bound.to ? Math.round(distanceMiles(bound.from, bound.to)) : undefined,
    eta: bound.eta,
    groundSpeedKt: round(ac.gs),
    verticalRateFpm: ac.baro_rate ?? ac.geom_rate,
    selectedAltitudeFt: ac.nav_altitude_mcp,
    mach: round(ac.mach, 2),
    trueAirspeedKt: ac.tas,
    windFromDeg: ac.wd,
    windKt: ac.ws,
    outsideTempC: ac.oat,
    squawk: ac.squawk,
    emergency,
  };
  // Leave out what the aircraft did not report, so the payload carries only real values.
  return Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined)) as FlightInfo;
}

/**
 * Flights in the air over the region, from ADS-B. Positions are real (reported by the aircraft), so no
 * schedule is involved and no lateness is claimed. Each flight gets a short glide along its heading so the
 * map keeps it moving smoothly between the ten-second refreshes.
 */
export function buildFlights(input: FlightsInput): Trip[] {
  const { now, diag } = input;
  const trips = airborneFlights(input).map((flight): Trip => {
    const { ac, callsign, phase } = flight;
    const seenMs = (ac.seen_pos ?? 0) * 1000;
    const at: LatLon = { lat: ac.lat, lon: ac.lon };
    const mps = ac.gs * KNOT_MPS;
    const t0 = now - seenMs;
    const end = advance(at, ac.track, (mps * (now + GLIDE_MS - t0)) / 1000);
    const motion: MotionLeg[] = [{ t0, t1: now + GLIDE_MS, path: [at.lat, at.lon, end.lat, end.lon] }];
    const now2 = advance(at, ac.track, (mps * seenMs) / 1000);

    const bound = boundFor(flight, now);
    // An airport on the map keeps the name riders know it by there; any other is "City (CODE)".
    const label = (a: FlightAirport, ours: boolean) => (ours ? a.name : `${a.city} (${a.code})`);
    const toIsOurs = phase.kind === "arriving" && bound.to?.code === phase.airport.code && !cachedRoute(callsign, now);
    const fromIsOurs = phase.kind === "departing" && bound.from?.code === phase.airport.code && !cachedRoute(callsign, now);
    const stops: StopCall[] = [
      ...(bound.from ? [{ id: bound.from.code, name: label(bound.from, fromIsOurs), state: "departed" as const }] : []),
      ...(bound.to ? [{ id: bound.to.code, name: label(bound.to, toIsOurs), state: "upcoming" as const, ...(bound.eta !== undefined ? { arrival: bound.eta } : {}) }] : []),
    ];
    const { name } = carrierOf(callsign);
    bump(diag, phase.kind);
    if (cachedRoute(callsign, now)) bump(diag, "withRoute");
    return finalizeTrip({
      id: `${ADSB_ID}:${ac.hex}`,
      operatorId: ADSB_ID,
      mode: "flights",
      number: callsign,
      routeName: `${name}${ac.t ? ` ${ac.t}` : ""}`,
      routeColor: "#3b5b92",
      origin: bound.from ? label(bound.from, fromIsOurs) : "",
      destination: bound.to ? label(bound.to, toIsOurs) : "",
      destinationAt: bound.to && !toIsOurs ? { lat: bound.to.lat, lon: bound.to.lon } : undefined,
      state: "enroute",
      position: {
        lat: now2.lat,
        lon: now2.lon,
        heading: ac.track,
        speedMph: ac.gs * MPH_PER_KNOT,
        altitudeFt: typeof ac.alt_baro === "number" ? ac.alt_baro : undefined,
        source: "reported",
      },
      motion,
      stops,
      updatedAt: t0,
      flight: flightInfo(flight, bound),
    });
  });
  if (diag) diag.kept = trips.length;
  return trips;
}

/**
 * Flights due at an airport: those bound for it (by their route, from wherever they are) or descending toward it, soonest
 * first, with the time they should reach it at their current speed. A guess from physics, labeled as such in the UI; there is no schedule here.
 */
export function buildFlightArrivals(input: FlightsInput & { airport: string }): Arrival[] {
  const { now, airport } = input;
  return airborneFlights(input)
    .flatMap((flight) => {
      const { ac, callsign } = flight;
      // Bound here by its route (from anywhere), or descending into it with no route known.
      const { to, eta } = boundFor(flight, now);
      if (!to || to.code !== airport || eta === undefined || eta > now + ARRIVALS_HORIZON_MS) return [];
      const { code } = carrierOf(callsign);
      return [{ tripId: `${ADSB_ID}:${ac.hex}`, route: code, color: "#3b5b92", textColor: "#FFFFFF", headsign: `${callsign}${ac.t ? ` · ${ac.t}` : ""}`, at: eta, platform: "" } satisfies Arrival];
    })
    .sort((a, b) => a.at - b.at)
    .slice(0, ARRIVALS_MAX);
}
