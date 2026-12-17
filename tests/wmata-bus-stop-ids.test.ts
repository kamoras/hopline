import { transit_realtime as rt } from "gtfs-realtime-bindings";
import { describe, expect, it } from "vitest";
import { rekeyStops } from "@/providers/wmata-bus/stop-ids";
import stops from "../data/wmata-bus/stops.json";
import legacy from "../data/wmata-bus/legacy-stop-ids.json";

const feed = (stopId: string) =>
  rt.FeedMessage.fromObject({
    header: { gtfsRealtimeVersion: "2.0" },
    entity: [
      { id: "t", tripUpdate: { trip: { tripId: "1" }, stopTimeUpdate: [{ stopId, arrival: { time: 1 } }] } },
      { id: "v", vehicle: { stopId, trip: { tripId: "1" } } },
      { id: "a", alert: { informedEntity: [{ stopId }] } },
    ],
  });
const ids = (f: rt.FeedMessage) => [f.entity[0]!.tripUpdate!.stopTimeUpdate![0]!.stopId, f.entity[1]!.vehicle!.stopId, f.entity[2]!.alert!.informedEntity![0]!.stopId];

describe("Metrobus stop ids across WMATA's December 2026 change", () => {
  it("turns an old stop id into the stop code the bundled stops use", () => {
    expect(ids(rekeyStops(feed("89"), { "89": "3000087" }))).toEqual(["3000087", "3000087", "3000087"]);
  });

  it("leaves a stop code (the new stop id) as it is, and is safe to run twice", () => {
    const f = rekeyStops(rekeyStops(feed("3000087"), { "89": "3000087" }), { "89": "3000087" });
    expect(ids(f)).toEqual(["3000087", "3000087", "3000087"]);
  });

  it("maps old ids to bundled stops, and no old id is also a code", () => {
    const table = legacy as Record<string, string>;
    // The table is frozen but stops.json is regenerated every week, so a stop WMATA has since dropped leaves an entry
    // whose code is no longer bundled. That is harmless (it rewrites to an id nothing matches, as the old id did), so
    // only require that nearly all codes still resolve: a low share means the stops are no longer keyed by code.
    const codes = Object.values(table);
    expect(codes.filter((code) => code in stops).length / codes.length).toBeGreaterThan(0.9);
    expect(Object.keys(table).some((id) => id in stops)).toBe(false);
  });
});
