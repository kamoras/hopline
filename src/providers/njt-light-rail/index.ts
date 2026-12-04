import type { Arrival } from "@/domain/arrival";
import type { Diagnostics, Trip } from "@/domain/trip";
import { indexAlerts } from "../gtfs/alerts";
import { lazy, lazyStaticData, type DataFiles } from "../gtfs/dataset";
import { fetchGtfsRt, type FeedMessage } from "../gtfs/feed";
import { summarizeLineStatus } from "../gtfs/line-status";
import { buildRealtimeTrips } from "../gtfs/realtime";
import { buildScheduledTrips } from "../gtfs/scheduled";
import { createSubwayStatic, subwayPlaces, type SubwayStatic } from "../gtfs/subway";
import { NJT_ATTRIBUTION_URL, NJT_BUS_API, njtRequest } from "../njt/session";
import type { FetchContext, TransitProvider } from "../types";

export const NJT_LIGHT_RAIL_ID = "njt-light-rail";
const NAME = "NJ Transit Light Rail";

const files: DataFiles = (name) => import(`../../../data/njt-light-rail/${name}.json`);
const data = lazyStaticData(files, { id: NJT_LIGHT_RAIL_ID, name: NAME });
const loadStatic = lazy(async () => createSubwayStatic(await data(), "name"));

const FEEDS = { trips: `${NJT_BUS_API.base}/getTripUpdates`, alerts: `${NJT_BUS_API.base}/getAlerts` };
const FEED_TTL_MS = 5_000;
const ALERTS_TTL_MS = 30_000;
const request = njtRequest(NJT_BUS_API);
const fetchFeed = (url: string, signal: AbortSignal, now: number, ttlMs = FEED_TTL_MS) => fetchGtfsRt(url, signal, { ttlMs, now, request });

/** The lines riders know, in order: Hudson-Bergen, Newark, River LINE (the badges the build script gives them). */
const LINE_ORDER = ["HBLR", "NLR", "RL"];
const MIN = 60_000;
const ARRIVALS_HORIZON_MS = 45 * MIN;
const ARRIVALS_MAX = 60;

/** The light rail trips in the bus API's feed (which is mostly buses). */
const lightRailOnly = (feed: FeedMessage, s: SubwayStatic): FeedMessage =>
  ({ ...feed, entity: feed.entity.filter((e) => !!s.lines[e.tripUpdate?.trip.routeId ?? ""]) }) as FeedMessage;

/**
 * Every light rail trip running now. NJ Transit's bus API lists each running trip and gives predictions for some (the
 * River LINE's, when checked) and none for others (its trip updates for the Hudson-Bergen and Newark lines said "no data"),
 * and no light rail vehicle reports a position. So each trip is placed by its predicted times where there are any and by the
 * timetable otherwise, always marked "estimated", and lateness is claimed only where the feed gives it. Trips the timetable
 * has that the feed does not list yet are added from the timetable. Without the feed (a login missing, an outage) the board
 * still works from the timetable alone, and the status page says why.
 */
async function buildTrips({ region, signal, now, diag }: FetchContext): Promise<Trip[]> {
  const s = await loadStatic();
  const [feed, alertFeed] = await Promise.all([
    fetchFeed(FEEDS.trips, signal, now).then(
      (f) => lightRailOnly(f, s),
      (err: unknown) => {
        diag.liveFeed = `timetable only: ${err instanceof Error ? err.message : "the live feed failed"}`;
        return undefined;
      },
    ),
    fetchFeed(FEEDS.alerts, signal, now, ALERTS_TTL_MS).catch(() => undefined),
  ]);
  const live = feed
    ? buildRealtimeTrips({ config: { id: NJT_LIGHT_RAIL_ID, name: NAME, mode: "subway" }, staticData: s.data, realtime: feed, alerts: indexAlerts(alertFeed, now), region, now, diag })
    : [];
  const listed = new Set(live.map((t) => t.id));
  const scheduled = buildScheduledTrips({ id: NJT_LIGHT_RAIL_ID, name: NAME, staticData: s.data, region, now, mode: "subway", diag: {} as Diagnostics }).filter((t) => !listed.has(t.id));
  diag.live = live.length;
  diag.timetableOnly = scheduled.length;
  diag.kept = live.length + scheduled.length;
  return [...live, ...scheduled];
}

/** NJ Transit's light rail: the Hudson-Bergen Light Rail, Newark Light Rail and River LINE, on the New Jersey metro board. */
export const njtLightRailProvider: TransitProvider = {
  id: NJT_LIGHT_RAIL_ID,
  name: NAME,
  attribution: {
    label: "NJ TRANSIT",
    url: NJT_ATTRIBUTION_URL,
    notice: "NJ TRANSIT light rail schedules, predictions and alerts provided by NJ TRANSIT. Trains without a live prediction are shown by the timetable. Hopline is not affiliated with or endorsed by NJ TRANSIT.",
  },
  mode: "subway",
  regionIds: ["new-jersey"],

  fetchTrips: buildTrips,

  async fetchPlaces({ region }) {
    return subwayPlaces(await loadStatic(), region.id);
  },

  /** What is due at a station, from the same trips the map shows, so a live prediction and the board agree. */
  async fetchArrivals(ctx, place) {
    const [s, trips] = await Promise.all([loadStatic(), buildTrips({ ...ctx, diag: {} })]);
    const wanted = new Set(place.codes ?? []);
    const out: Arrival[] = [];
    for (const trip of trips) {
      const scheduleId = trip.id.slice(NJT_LIGHT_RAIL_ID.length + 1);
      const line = s.lines[s.data.trip(scheduleId)?.routeId ?? ""];
      if (!line || trip.delayStatus === "canceled") continue;
      for (const stop of trip.stops) {
        const at = stop.departure ?? stop.arrival;
        // A terminus is where a train ends, not somewhere to board it.
        if (!wanted.has(stop.id) || at === undefined || at < ctx.now || at - ctx.now > ARRIVALS_HORIZON_MS || stop === trip.stops.at(-1)) continue;
        out.push({ tripId: scheduleId, route: line.short, color: line.color, textColor: line.text ?? "#FFFFFF", headsign: trip.destination, at, platform: stop.id });
      }
    }
    return out.sort((a, b) => a.at - b.at).slice(0, ARRIVALS_MAX);
  },

  async fetchLineStatus({ signal, now }) {
    const { lines } = await loadStatic();
    const style = new Map(Object.values(lines).map((l) => [l.short, { color: l.color, text: l.text ?? "#FFFFFF" }]));
    const feed = await fetchFeed(FEEDS.alerts, signal, now, ALERTS_TTL_MS); // a failure means status is unknown, not good
    return summarizeLineStatus({ feed, now, order: LINE_ORDER, lineOf: (routeId) => lines[routeId]?.short, style });
  },

  async fetchLines() {
    return (await loadStatic()).data.lines();
  },
};
