import { transit_realtime as rt } from "gtfs-realtime-bindings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Place } from "@/domain/place";
import { NEW_JERSEY, NORTHEAST } from "@/domain/region";
import meta from "../data/njt-light-rail/meta.json";
import { generatedProviders } from "@/providers/generated";
import { createRealtimeRailProvider } from "@/providers/gtfs/rail-provider";
import { createStaticData } from "@/providers/gtfs/static";
import { njtLightRailProvider as lightRail } from "@/providers/njt-light-rail";
import { njtRequest, njtTrack, resetNjtSessions, sessionToken, SIGN_IN_COOLDOWN_MS, type NjtApi } from "@/providers/njt/session";
import { PROVIDERS } from "@/providers/registry";

const USER = "rider@example.com";
const PASS = "not-the-real-password";
const API: NjtApi = { label: "Test RailData", base: "https://njt.test/api/GTFSRT", login: "getToken" };

const encode = (entity: object[], timestamp = Math.floor(Date.now() / 1000)) =>
  rt.FeedMessage.encode(rt.FeedMessage.fromObject({ header: { gtfsRealtimeVersion: "2.0", timestamp }, entity })).finish();

/** A fake NJ Transit API: hands out numbered tokens, honors only the latest, and serves feeds by endpoint. */
function fakeNjt(feeds: Record<string, Uint8Array> = {}, { signIn = "ok" as "ok" | "refused" | "down" } = {}) {
  const calls: { url: string; body: Record<string, string> }[] = [];
  let issued = 0;
  let valid = "";
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = Object.fromEntries([...((init?.body as FormData | undefined)?.entries() ?? [])].map(([k, v]) => [k, String(v)]));
    calls.push({ url, body });
    if (url.endsWith("/getToken") || url.endsWith("/authenticateUser")) {
      if (signIn === "down") return new Response("unavailable", { status: 503 });
      if (signIn === "refused") return Response.json({ Authenticated: "False", UserToken: null });
      valid = `token-${++issued}`;
      return Response.json({ Authenticated: "True", UserToken: valid });
    }
    if (body.token !== valid) return Response.json({ errorMessage: "Invalid token." }, { status: 500 });
    const feed = feeds[url.split("/").at(-1)!];
    return feed ? new Response(feed as BodyInit) : new Response("Feed file not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, signIns: () => issued, expire: () => void (valid = "expired-upstream") };
}

beforeEach(() => {
  resetNjtSessions();
  vi.stubEnv("NJT_USERNAME", USER);
  vi.stubEnv("NJT_PASSWORD", PASS);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const leaks = (text: string) => text.includes(USER) || text.includes(PASS);

describe("NJ Transit sign-in", () => {
  const signal = AbortSignal.timeout(5000);
  const feedUrl = `${API.base}/getVehiclePositions`;

  it("signs in once, posting the login as form fields, and every request after shares the token", async () => {
    const njt = fakeNjt({ getVehiclePositions: encode([]) });
    const request = njtRequest(API);
    const responses = await Promise.all([request(feedUrl, signal), request(feedUrl, signal), request(feedUrl, signal)]);
    await request(feedUrl, signal);
    expect(responses.every((r) => r.ok)).toBe(true);
    expect(njt.signIns()).toBe(1); // RailData limits tokens a day: concurrent requests wait for the one sign-in
    expect(njt.calls[0]).toEqual({ url: `${API.base}/getToken`, body: { username: USER, password: PASS } });
    expect(njt.calls.slice(1).every((c) => c.body.token === "token-1" && !("password" in c.body))).toBe(true);
    expect(njt.calls.some((c) => leaks(c.url))).toBe(false); // the login never goes in a URL
  });

  it("signs in again only when a feed refuses the token, and retries that request once", async () => {
    const njt = fakeNjt({ getVehiclePositions: encode([]) });
    const request = njtRequest(API);
    await request(feedUrl, signal);
    njt.expire();
    const res = await request(feedUrl, signal);
    expect(res.ok).toBe(true);
    expect(njt.signIns()).toBe(2);
    expect(njt.calls.at(-1)!.body.token).toBe("token-2");
  });

  it("does not sign in again when a feed fails for another reason", async () => {
    const njt = fakeNjt({}); // every feed is missing
    const res = await njtRequest(API)(`${API.base}/getAlerts`, signal);
    expect(res.status).toBe(404);
    expect(njt.signIns()).toBe(1);
  });

  it("waits before trying a refused sign-in again, and never names the login in an error", async () => {
    const njt = fakeNjt({}, { signIn: "refused" });
    const first = await sessionToken(API).catch((e: Error) => e);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/Test RailData refused the sign-in/);
    expect(leaks((first as Error).message)).toBe(false);
    const again = await sessionToken(API).catch((e: Error) => e);
    expect((again as Error).message).toMatch(/trying again in 5 min/);
    expect(njt.calls).toHaveLength(1); // the cooldown spared the day's token allowance
    await sessionToken(API, Date.now() + SIGN_IN_COOLDOWN_MS + 1).catch(() => undefined);
    expect(njt.calls).toHaveLength(2);
  });

  it("says plainly when the login is not set, without asking NJ Transit", async () => {
    const njt = fakeNjt({});
    vi.stubEnv("NJT_PASSWORD", "");
    await expect(sessionToken(API)).rejects.toThrow("NJT_USERNAME and NJT_PASSWORD are not set");
    expect(njt.calls).toHaveLength(0);
  });

  it("reads the track a train is assigned, ignoring the dispatcher's track names", () => {
    const track = (stopHeadsign: string) => njtTrack({ stopTimeProperties: { stopHeadsign } });
    expect(track("Track:7")).toBe("7");
    expect(track("Track:13")).toBe("13");
    expect(track("Track:A")).toBe("A");
    expect(track("Track:Single")).toBeUndefined();
    expect(track("Track:Siding")).toBeUndefined();
    expect(track("Track:BC N")).toBeUndefined();
    expect(track("")).toBeUndefined();
    expect(njtTrack({})).toBeUndefined();
  });
});

describe("NJ Transit rail", () => {
  const NOW = Date.UTC(2026, 11, 3, 22, 0); // 5:00 pm in New York
  const DATE = "20261203";
  const staticData = createStaticData(
    {
      stops: { "105": ["New York Penn", 40.75, -73.992], "38187": ["Secaucus Junction", 40.761, -74.076] },
      routes: { "10": { name: "Northeast Corridor", color: "#DD3439" } },
      // Train 3863, scheduled from track 2 at Penn Station.
      trips: { "1326": ["3863", "10", "Secaucus Junction", 0, `105@${17 * 60 + 5}#2;38187@${17 * 60 + 15}`, 0, -1] },
      services: [DATE],
      shapes: [],
    },
    { id: "njt", name: "NJ Transit" },
  );
  const tripUpdates = encode(
    [
      {
        id: "1",
        tripUpdate: {
          trip: { tripId: "1326", routeId: "10", startDate: DATE },
          stopTimeUpdate: [
            { stopSequence: 1, stopId: "105", departure: { delay: 120, time: NOW / 1000 + 7 * 60 }, stopTimeProperties: { stopHeadsign: "Track:7" } },
            { stopSequence: 2, stopId: "38187", arrival: { delay: 120, time: NOW / 1000 + 17 * 60 }, stopTimeProperties: { stopHeadsign: "Track:Single" } },
          ],
        },
      },
    ],
    NOW / 1000,
  );
  const vehicles = encode([{ id: "3863", vehicle: { trip: { tripId: "1326", routeId: "10" }, position: { latitude: 40.75, longitude: -73.992 }, vehicle: { id: "3863" } } }], NOW / 1000);

  it("matches trips by id through a signed-in session and shows the track the train is given", async () => {
    const njt = fakeNjt({ getTripUpdates: tripUpdates, getVehiclePositions: vehicles, getAlerts: encode([]) });
    const provider = createRealtimeRailProvider({
      realtime: { id: "njt", name: "NJ Transit", trackOf: njtTrack },
      attribution: { label: "NJ TRANSIT", url: "https://test", notice: "n" },
      regionIds: ["northeast"],
      staticData: () => Promise.resolve(staticData),
      feeds: { tripUpdates: `${API.base}/getTripUpdates`, vehicles: `${API.base}/getVehiclePositions`, alerts: `${API.base}/getAlerts` },
      request: njtRequest(API),
    });
    const diag = {};
    const [trip] = await provider.fetchTrips({ region: NORTHEAST, signal: AbortSignal.timeout(5000), now: NOW, diag });
    expect(trip).toMatchObject({ id: "njt:1326", number: "3863", delayMinutes: 2 });
    expect(trip!.position?.source).toBe("reported");
    expect(trip!.stops[0]!.platform).toBe("7"); // the live assignment beats the timetable's track 2
    expect(trip!.stops[1]!.platform).toBeUndefined(); // "Single" is a dispatcher's track, not a platform
    expect(diag).toMatchObject({ matchedByTripId: 1 });
    expect(njt.signIns()).toBe(1);
  });
});

describe("NJ Transit light rail", () => {
  // A weekday evening (6:00 pm in New York) a week into the bundled timetable, which is refreshed weekly.
  const from = (meta as { horizon: { from: string } }).horizon.from;
  const day = new Date(Date.UTC(+from.slice(0, 4), +from.slice(4, 6) - 1, +from.slice(6, 8) + 7));
  while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  const NOW = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 0);
  const ctx = (diag: Record<string, unknown> = {}) => ({ region: NEW_JERSEY, signal: AbortSignal.timeout(5000), now: NOW, diag: diag as never });
  const feed = (entity: object[]) => ({ getTripUpdates: encode(entity, NOW / 1000), getAlerts: encode([], NOW / 1000) });

  it("runs from the timetable alone when the live feed is out, and says why", async () => {
    vi.stubEnv("NJT_USERNAME", "");
    const diag: Record<string, unknown> = {};
    const trips = await lightRail.fetchTrips(ctx(diag));
    expect(trips.length).toBeGreaterThan(10);
    expect(new Set(trips.map((t) => t.number))).toEqual(new Set(["HBLR", "NLR", "RL"]));
    for (const t of trips) {
      expect(t.mode).toBe("subway");
      expect(t.delayStatus).toBe("unknown"); // nothing is claimed about lateness
      if (t.position) expect(t.position.source).toBe("estimated");
    }
    expect(String(diag.liveFeed)).toMatch(/timetable only: NJT_USERNAME and NJT_PASSWORD are not set/);
  });

  it("uses a live prediction where the feed has one, and the timetable for the rest", async () => {
    vi.stubEnv("NJT_USERNAME", "");
    const scheduled = await lightRail.fetchTrips(ctx());
    vi.stubEnv("NJT_USERNAME", USER);
    const target = scheduled.find((t) => t.number === "RL" && t.stops.filter((s) => s.state === "upcoming").length > 2)!;
    const tripId = target.id.split(":")[1]!;
    const next = target.stops.find((s) => s.state === "upcoming")!;
    const other = scheduled.find((t) => t.number === "HBLR")!;
    fakeNjt(
      feed([
        { id: "lr", tripUpdate: { trip: { tripId, routeId: "RvLN" }, stopTimeUpdate: [{ stopId: next.id, arrival: { delay: 360, time: next.scheduledArrival! / 1000 + 360 } }] } },
        // The Hudson-Bergen line's updates said "no data" when checked: still listed, with nothing claimed.
        { id: "hb", tripUpdate: { trip: { tripId: other.id.split(":")[1]!, routeId: "HBLR" }, stopTimeUpdate: [{ stopSequence: 1, stopId: other.stops[0]!.id, scheduleRelationship: "NO_DATA" }] } },
        { id: "bus", tripUpdate: { trip: { tripId: "999", routeId: "139" }, stopTimeUpdate: [] } },
      ]),
    );
    const diag: Record<string, unknown> = {};
    const trips = await lightRail.fetchTrips(ctx(diag));
    const live = trips.find((t) => t.id === target.id)!;
    expect(live.delayMinutes).toBe(6);
    expect(live.delayStatus).toBe("minor");
    expect(live.position?.source).toBe("estimated"); // light rail reports no positions; it is placed by its prediction
    expect(trips.find((t) => t.id === other.id)!.delayStatus).toBe("unknown");
    expect(trips.filter((t) => t.id === target.id)).toHaveLength(1); // never twice, live and scheduled
    expect(trips).toHaveLength(scheduled.length);
    expect(diag).toMatchObject({ live: 2, matchedByTripId: 2 });

    // The station board agrees with the map: the late train is due when the feed says.
    const places = await lightRail.fetchPlaces!(ctx());
    const station = places.find((p) => p.codes?.includes(next.id))!;
    const arrivals = await lightRail.fetchArrivals!(ctx(), station as Place);
    expect(arrivals.find((a) => a.tripId === tripId)?.at).toBe(next.scheduledArrival! + 360_000);
    expect(arrivals.every((a) => a.at >= NOW)).toBe(true);
  });

  it("lists each station once under the name riders use, sharing names with the trains", async () => {
    const names = (await lightRail.fetchPlaces!(ctx())).map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of ["Hoboken", "Newark Penn", "Trenton", "Exchange Place", "Cooper Street/Rutgers"]) expect(names).toContain(n);
    expect(names.some((n) => /light rail|station$/i.test(n))).toBe(false);
  });
});

describe("NJ Transit and the ingested catalog", () => {
  it("replaces the generated timetable boards for NJ Transit rail and light rail", () => {
    const generated = (handBuilt: typeof PROVIDERS) => generatedProviders(handBuilt, "New Jersey", "https://data.example").map((p) => p.id);
    expect(generated(PROVIDERS)).not.toContain("new-jersey-transit-nj-transit-509-rail");
    expect(generated(PROVIDERS)).not.toContain("new-jersey-transit-nj-transit-509-subway");
    // Without the light rail provider the generated board would come back: it is the New Jersey metro board that covers it.
    expect(generated(PROVIDERS.filter((p) => p.id !== "njt-light-rail"))).toContain("new-jersey-transit-nj-transit-509-subway");
  });
});
