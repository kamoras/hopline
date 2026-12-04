import type { FeedMessage } from "../gtfs/feed";

/**
 * Metrobus stops are keyed by their public stop code (see `stopKeyFromCode` in scripts/build-rail-gtfs.ts). On
 * 9 December 2026 WMATA's feeds switch their stop_id to that code; before then they send the old id. This rewrites the
 * old ids in a decoded feed to codes, using a table frozen from the last feed with the old ids, so the bundled stops
 * match whichever ids the live feed sends. It is safe to run more than once: codes and old ids never overlap.
 */
export function rekeyStops(feed: FeedMessage, legacy: Record<string, string>): FeedMessage {
  const code = (id: string | null | undefined) => (id ? (legacy[id] ?? id) : id);
  for (const e of feed.entity) {
    for (const u of e.tripUpdate?.stopTimeUpdate ?? []) if (u.stopId) u.stopId = code(u.stopId);
    if (e.vehicle?.stopId) e.vehicle.stopId = code(e.vehicle.stopId);
    for (const i of e.alert?.informedEntity ?? []) if (i.stopId) i.stopId = code(i.stopId);
  }
  return feed;
}

/** Old Metrobus stop id -> stop code. Remove once the old ids have stopped appearing (after December 2026). */
export const loadLegacyStopIds = async (): Promise<Record<string, string>> =>
  (await import("../../../data/wmata-bus/legacy-stop-ids.json")).default as Record<string, string>;
