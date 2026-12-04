import { createLiveProvider } from "../gtfs/live-provider";
import type { DataFiles } from "../gtfs/dataset";
import { NJT_ATTRIBUTION_URL, NJT_BUS_API, njtRequest } from "../njt/session";

export const NJT_BUS_ID = "njt-bus";

const files: DataFiles = (name) => import(`../../../data/njt-bus/${name}.json`);

/**
 * NJ Transit's buses (statewide, and into Manhattan and Philadelphia) via the bus API's GTFS-Realtime feeds (`GTFSG2`), over
 * stops, routes and track from the same API's schedule. Same developer login as the trains; the feeds also carry light rail,
 * which the bus schedule's routes leave out (it has its own provider).
 */
export const njtBusProvider = createLiveProvider({
  id: NJT_BUS_ID,
  name: "NJ Transit Bus",
  mode: "bus",
  regionIds: ["new-jersey"],
  attribution: {
    label: "NJ TRANSIT",
    url: NJT_ATTRIBUTION_URL,
    notice: "NJ TRANSIT bus schedule and real-time data provided by NJ TRANSIT. Hopline is not affiliated with or endorsed by NJ TRANSIT.",
  },
  files,
  placeIds: "stop",
  feeds: {
    tripUpdates: `${NJT_BUS_API.base}/getTripUpdates`,
    vehicles: `${NJT_BUS_API.base}/getVehiclePositions`,
    alerts: `${NJT_BUS_API.base}/getAlerts`,
  },
  request: njtRequest(NJT_BUS_API),
});
