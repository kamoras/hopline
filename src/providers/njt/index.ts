import { createRealtimeRailProvider } from "../gtfs/rail-provider";
import { lazyStaticData, type DataFiles } from "../gtfs/dataset";
import { NJT_ATTRIBUTION_URL, NJT_RAIL_API, njtRequest, njtTrack } from "./session";

export const NJT_ID = "njt";

const files: DataFiles = (name) => import(`../../../data/njt/${name}.json`);
const staticData = lazyStaticData(files, { id: NJT_ID, name: "NJ Transit" });

/**
 * NJ Transit commuter rail via RailData's GTFS-Realtime feeds (trip updates, vehicle positions, alerts) over its own
 * schedule (`getGTFS`), whose trip ids the feeds use. The feeds need a session token from the developer login (see
 * `session.ts`); the track each train is assigned comes from the feed, so Penn Station's track shows as soon as it is posted.
 */
export const njtProvider = createRealtimeRailProvider({
  realtime: { id: NJT_ID, name: "NJ Transit", trackOf: njtTrack },
  attribution: {
    label: "NJ TRANSIT",
    url: NJT_ATTRIBUTION_URL,
    notice: "NJ TRANSIT rail schedule and real-time data provided by NJ TRANSIT. Hopline is not affiliated with or endorsed by NJ TRANSIT.",
  },
  regionIds: ["northeast"],
  staticData,
  feeds: {
    tripUpdates: `${NJT_RAIL_API.base}/getTripUpdates`,
    vehicles: `${NJT_RAIL_API.base}/getVehiclePositions`,
    alerts: `${NJT_RAIL_API.base}/getAlerts`,
  },
  request: njtRequest(NJT_RAIL_API),
});
