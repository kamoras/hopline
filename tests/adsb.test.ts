import { describe, expect, it } from "vitest";
import { NORTHEAST_AIR } from "@/domain/region";
import { NORTHEAST_AIRPORTS } from "@/providers/adsb/airports";
import { buildAirportStatus, parseAirportStatus } from "@/providers/adsb/faa";
import { buildFlightArrivals, buildFlights, classify, type Aircraft } from "@/providers/adsb/normalize";
import { positionAt, compileLegs } from "@/lib/motion";

const NOW = Date.UTC(2026, 9, 30, 18, 0, 0);
const jfk = NORTHEAST_AIRPORTS.find((a) => a.code === "JFK")!;

/** An aircraft 20 nautical miles due east of JFK. */
const base: Aircraft = { hex: "abc123", flight: "DAL1283 ", t: "B712", lat: 40.6413, lon: -73.7781 + 20 / 46.4, gs: 200, track: 270, alt_baro: 3000, baro_rate: -700, seen_pos: 0.4 };
const build = (aircraft: Aircraft[]) => buildFlights({ aircraft, airports: NORTHEAST_AIRPORTS, region: NORTHEAST_AIR, now: NOW });

describe("classify", () => {
  it("calls a plane descending toward an airport an arrival there", () => {
    const phase = classify({ ...base, lat: base.lat!, lon: base.lon!, track: 270 }, NORTHEAST_AIRPORTS);
    expect(phase).toMatchObject({ kind: "arriving", airport: { code: "JFK" } });
  });

  it("does not send a plane that is still too high to land at a closer airport", () => {
    // 12 nm east of Long Island MacArthur at 9,000 ft heading west: ISP is ahead but out of reach; it is bound for a bigger airport.
    const isp = NORTHEAST_AIRPORTS.find((a) => a.code === "ISP")!;
    const high = { ...base, lat: isp.lat, lon: isp.lon + 12 / 46.4, alt_baro: 9000, baro_rate: -1200 };
    const phase = classify(high as never, NORTHEAST_AIRPORTS);
    expect(phase.kind).toBe("arriving");
    expect(phase.kind === "arriving" && phase.airport.code).not.toBe("ISP");
    // The same plane at 2,500 ft really is landing at ISP.
    expect(classify({ ...high, alt_baro: 2500, baro_rate: -600 } as never, NORTHEAST_AIRPORTS)).toMatchObject({ kind: "arriving", airport: { code: "ISP" } });
  });

  it("calls a climbing plane near an airport a departure, and a high flyer an overflight", () => {
    expect(classify({ ...base, track: 90, baro_rate: 2200, alt_baro: 5000 } as never, NORTHEAST_AIRPORTS)).toMatchObject({ kind: "departing", airport: { code: "JFK" } });
    expect(classify({ ...base, alt_baro: 36000, baro_rate: 0 } as never, NORTHEAST_AIRPORTS)).toEqual({ kind: "overflying" });
  });
});

describe("buildFlights", () => {
  it("shows airline flights in the air with their real position, speed and altitude", () => {
    const [trip] = build([base]);
    expect(trip).toMatchObject({ id: "adsb:abc123", mode: "flights", number: "DAL1283", routeName: "Delta B712", state: "enroute", delayStatus: "unknown" });
    expect(trip!.position).toMatchObject({ source: "reported", heading: 270, altitudeFt: 3000 });
    expect(trip!.position!.speedMph).toBeCloseTo(200 * 1.15078, 1);
    expect(trip!.destination).toBe("New York JFK");
    expect(trip!.stops[0]).toMatchObject({ name: "New York JFK", state: "upcoming" });
    // about 20 nm at 200 knots: six minutes
    expect(Math.abs(trip!.stops[0]!.arrival! - NOW - 6 * 60_000)).toBeLessThan(30_000);
  });

  it("drops what is not an airline flight in the air: ground traffic, private aircraft, lost signals, other skies", () => {
    const trips = build([
      { ...base, hex: "g", alt_baro: "ground" },
      { ...base, hex: "n", flight: "N123AB" },
      { ...base, hex: "none", flight: undefined },
      { ...base, hex: "stale", seen_pos: 120 },
      { ...base, hex: "far", lat: 30, lon: -90 },
      { ...base, hex: "ok", flight: "UAL12" },
    ]);
    expect(trips.map((t) => t.number)).toEqual(["UAL12"]);
  });

  it("keeps the plane moving between refreshes with a glide along its heading", () => {
    const [trip] = build([{ ...base, track: 90, alt_baro: 36000, baro_rate: 0, gs: 480, seen_pos: 2 }]);
    const [leg] = trip!.motion!;
    expect(leg!.t0).toBe(NOW - 2000); // from when the aircraft actually reported
    expect(leg!.t1).toBeGreaterThan(NOW + 20_000);
    const [startLat, startLon, endLat, endLon] = leg!.path;
    expect(endLat).toBeCloseTo(startLat!, 3); // due east: latitude holds
    expect(endLon).toBeGreaterThan(startLon!);
    const at = positionAt(compileLegs(trip!.motion!), NOW + 10_000, 0)!;
    expect(at.lon).toBeGreaterThan(trip!.position!.lon); // already ahead of the reported spot, still moving
  });
});

describe("buildFlightArrivals", () => {
  it("lists flights descending into an airport, soonest first", () => {
    const arrivals = buildFlightArrivals({
      aircraft: [
        { ...base, hex: "late", flight: "AAL9", gs: 150, lon: base.lon! + 0.2 },
        { ...base, hex: "soon", flight: "UAL1" },
        { ...base, hex: "cruise", flight: "SWA5", alt_baro: 36000, baro_rate: 0 },
      ],
      airports: NORTHEAST_AIRPORTS,
      region: NORTHEAST_AIR,
      now: NOW,
      airport: "JFK",
    });
    expect(arrivals.map((a) => a.headsign.split(" ")[0])).toEqual(["UAL1", "AAL9"]);
    expect(arrivals[0]).toMatchObject({ route: "UAL", tripId: "adsb:soon" });
    expect(jfk.code).toBe("JFK");
  });
});

describe("FAA airport status", () => {
  const xml = `<AIRPORT_STATUS_INFORMATION>
    <Delay_type><Name>General Arrival/Departure Delay Info</Name><Arrival_Departure_Delay_List>
      <Delay><ARPT>LGA</ARPT><Reason>STAFF:Staffing</Reason><Arrival_Departure Type="Departure"><Min>30 minutes</Min><Max>44 minutes</Max><Trend>Decreasing</Trend></Arrival_Departure></Delay>
    </Arrival_Departure_Delay_List></Delay_type>
    <Delay_type><Name>Ground Delay Programs</Name><Ground_Delay_List>
      <Ground_Delay><ARPT>EWR</ARPT><Reason>WEATHER:Low Ceilings</Reason><Avg>57 minutes</Avg><Max>2 hours</Max></Ground_Delay>
    </Ground_Delay_List></Delay_type>
    <Delay_type><Name>Ground Stop Programs</Name><Ground_Stop_List>
      <Program><ARPT>JFK</ARPT><Reason>WEATHER:Thunderstorms</Reason><End_Time>8:30 pm EDT</End_Time></Program>
    </Ground_Stop_List></Delay_type>
    <Delay_type><Name>Airport Closures</Name><Airport_Closure_List>
      <Airport><ARPT>LAX</ARPT><Reason>!LAX 05/277 AD AP CLSD</Reason><Reopen>May 28 at 16:00 UTC.</Reopen></Airport>
    </Airport_Closure_List></Delay_type>
  </AIRPORT_STATUS_INFORMATION>`;

  it("understands delays, ground delay programs, ground stops and closures", () => {
    const found = parseAirportStatus(xml);
    expect(found.map((f) => [f.airport, f.state])).toEqual([["JFK", "suspended"], ["EWR", "delays"], ["LGA", "delays"], ["LAX", "suspended"]]);
  });

  it("reports every covered airport, good unless the FAA says otherwise, with the reason in words", () => {
    const status = buildAirportStatus(xml, NORTHEAST_AIRPORTS);
    const by = Object.fromEntries(status.map((s) => [s.route, s]));
    expect(status).toHaveLength(NORTHEAST_AIRPORTS.length); // LAX is not ours
    expect(by.JFK).toMatchObject({ state: "suspended" });
    expect(by.JFK!.alerts[0]!.headline).toBe("Ground stop: thunderstorms, until 8:30 pm EDT");
    expect(by.EWR!.alerts[0]!.headline).toContain("57 minutes");
    expect(by.LGA!.alerts[0]!.headline).toBe("Departure delays of 30 minutes to 44 minutes (decreasing), staffing");
    expect(by.PHL).toMatchObject({ state: "good", alerts: [] });
  });
});

describe("flights bound anywhere", () => {
  it("times the arrival at the far end of its route, even an airport the map does not cover, with the aircraft's details", async () => {
    const { seedRoute, clearRoutes } = await import("@/providers/adsb/routes");
    clearRoutes();
    const atl = { iata: "ATL", name: "Hartsfield Jackson Atlanta International Airport", city: "Atlanta", lat: 33.6367, lon: -84.4281 };
    const bos = { iata: "BOS", name: "Boston Logan International Airport", city: "Boston", lat: 42.3656, lon: -71.0096 };
    seedRoute("DAL1283", [bos, atl], NOW);
    // Over New Jersey, cruising southwest toward Atlanta at 450 knots.
    const cruising: Aircraft = { ...base, lat: 40.0, lon: -75.0, track: 230, alt_baro: 36000, baro_rate: 0, gs: 450, r: "N123DL", squawk: "2241", mach: 0.78, emergency: "none" };
    const [trip] = build([cruising]);
    expect(trip!.destination).toBe("Atlanta (ATL)");
    expect(trip!.origin).toBe("Boston (BOS)");
    expect(trip!.stops.map((s) => [s.id, s.state])).toEqual([["BOS", "departed"], ["ATL", "upcoming"]]);
    const f = trip!.flight!;
    expect(f).toMatchObject({ registration: "N123DL", aircraftType: "B712", aircraftName: "Boeing 717", airline: "Delta", squawk: "2241", mach: 0.78, groundSpeedKt: 450 });
    expect(f.emergency).toBeUndefined();
    expect(f.to?.code).toBe("ATL");
    // About 680 statute miles (590 nm) left: about 79 minutes at 450 knots, plus 4 for the approach.
    expect(f.distanceLeftMi).toBeGreaterThan(650);
    expect(f.distanceLeftMi).toBeLessThan(710);
    const minutes = (f.eta! - NOW) / 60_000;
    expect(minutes).toBeGreaterThan(78);
    expect(minutes).toBeLessThan(88);
    expect(trip!.stops[1]!.arrival).toBe(f.eta);
    clearRoutes();
  });

  it("does not time an arrival the plane is flying away from (a stale route)", async () => {
    const { seedRoute, clearRoutes } = await import("@/providers/adsb/routes");
    clearRoutes();
    seedRoute("DAL1283", [{ iata: "ATL", name: "ATL", city: "Atlanta", lat: 33.6, lon: -84.4 }, { iata: "MIA", name: "MIA", city: "Miami", lat: 25.8, lon: -80.3 }], NOW);
    const [trip] = build([{ ...base, lat: 40.0, lon: -75.0, track: 10, alt_baro: 36000, baro_rate: 0, gs: 450 }]);
    expect(trip!.flight!.eta).toBeUndefined();
    clearRoutes();
  });

  it("lists a flight from anywhere at the airport it is bound for, once it is due within the hour", async () => {
    const { seedRoute, clearRoutes } = await import("@/providers/adsb/routes");
    clearRoutes();
    seedRoute("UAL12", [{ iata: "ORD", name: "O'Hare", city: "Chicago", lat: 41.97, lon: -87.9 }, { iata: "JFK", name: "JFK", city: "New York", lat: jfk.lat, lon: jfk.lon }], NOW);
    // 200 nm west of JFK, cruising east: about half an hour out, too high to be "descending into" it yet.
    const ac: Aircraft = { ...base, flight: "UAL12", lat: 40.64, lon: -73.78 - 200 / 45.5, track: 90, alt_baro: 34000, baro_rate: 0, gs: 450 };
    const due = buildFlightArrivals({ aircraft: [ac], airports: NORTHEAST_AIRPORTS, region: NORTHEAST_AIR, now: NOW, airport: "JFK" });
    expect(due.map((a) => a.headsign)).toEqual(["UAL12 · B712"]);
    clearRoutes();
  });
});
