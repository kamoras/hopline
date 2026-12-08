import type { Board } from "@/domain/board";
import { getMode, MODES } from "@/domain/modes";
import { getRegion } from "@/domain/region";
import { adsbProvider } from "./adsb";
import { amtrakProvider } from "./amtrak";
import { demoProvider } from "./demo";
import { demoBusProvider } from "./demo/bus";
import { demoFlightsProvider } from "./demo/flights";
import { demoSubwayProvider } from "./demo/subway";
import { hartfordLineProvider } from "./hartford-line";
import { marcProvider } from "./marc";
import { mbtaBusProvider } from "./mbta-bus";
import { lirrProvider } from "./lirr";
import { cttransitProvider } from "./cttransit";
import { norwalkProvider } from "./norwalk";
import { hartProvider } from "./hart";
import { portlandMeProvider } from "./portland-me";
import { prtBusProvider } from "./prt-bus";
import { prtRailProvider } from "./prt-rail";
import { fairfaxConnectorProvider } from "./fairfax-connector";
import { dashProvider } from "./dash";
import { lantaProvider } from "./lanta";
import { bartaProvider } from "./barta";
import { redRoseProvider } from "./red-rose";
import { rabbittransitProvider } from "./rabbittransit";
import { mbtaCommuterRailProvider } from "./mbta-cr";
import { mbtaFerryProvider } from "./mbta-ferry";
import { mbtaSubwayProvider } from "./mbta-subway";
import { mnrProvider } from "./mnr";
import { mtaBusProvider } from "./mta-bus";
import { nyctProvider } from "./nyct";
import { njtProvider } from "./njt";
import { njtBusProvider } from "./njt-bus";
import { njtLightRailProvider } from "./njt-light-rail";
import { nycFerryProvider } from "./nyc-ferry";
import { nyWaterwayProvider } from "./nywaterway";
import { rooseveltTramProvider } from "./roosevelt-tram";
import { seastreakProvider } from "./seastreak";
import { statueFerriesProvider } from "./statue-ferries";
import { siFerryProvider } from "./nyc-sif";
import { septaBusProvider } from "./septa-bus";
import { septaMetroProvider } from "./septa-metro";
import { septaRailProvider } from "./septa-rail";
import { shorelineEastProvider } from "./shoreline-east";
import type { TransitProvider } from "./types";
import { vreProvider } from "./vre";
import { wmataProvider } from "./wmata";
import { wmataBusProvider } from "./wmata-bus";
import { generatedProviders } from "./generated";
import { isServed } from "./generated/published";

const HAND_BUILT: readonly TransitProvider[] = [mnrProvider, lirrProvider, njtProvider, mbtaCommuterRailProvider, marcProvider, vreProvider, septaRailProvider, amtrakProvider, shorelineEastProvider, hartfordLineProvider, nyctProvider, mbtaSubwayProvider, wmataProvider, septaMetroProvider, njtLightRailProvider, mbtaBusProvider, septaBusProvider, wmataBusProvider, mtaBusProvider, njtBusProvider, cttransitProvider, norwalkProvider, hartProvider, portlandMeProvider, prtBusProvider, prtRailProvider, fairfaxConnectorProvider, dashProvider, lantaProvider, bartaProvider, redRoseProvider, rabbittransitProvider, nycFerryProvider, nyWaterwayProvider, seastreakProvider, statueFerriesProvider, siFerryProvider, mbtaFerryProvider, rooseveltTramProvider, adsbProvider];

/** Every data source the app knows about. Add new providers above; agencies from the ingestion catalog follow when switched on. */
export const PROVIDERS: readonly TransitProvider[] =
  process.env.HOPLINE_DEMO === "1" ? [demoProvider, demoSubwayProvider, demoFlightsProvider, demoBusProvider] : [...HAND_BUILT, ...generatedProviders(HAND_BUILT)];

/** Providers that serve this exact mode and region; nothing else leaks into a board. */
export function selectProviders(all: readonly TransitProvider[], { mode, region }: Board): TransitProvider[] {
  return all.filter((p) => p.mode === mode && p.regionIds.includes(region.id));
}

export const providersFor = (board: Board) => selectProviders(PROVIDERS, board);

/** Every (mode, region) some provider serves, in stable order. */
export function deriveBoards(all: readonly TransitProvider[]): Board[] {
  const boards = new Map<string, Board>();
  for (const p of all) {
    for (const id of p.regionIds) {
      const region = getRegion(id);
      if (region) boards.set(`${p.mode}/${id}`, { mode: p.mode, region });
    }
  }
  // Modes in the order MODES lists them (trains, metro, flights): the order of the mode tabs and the chooser.
  const modeOrder = (m: Board["mode"]) => Object.keys(MODES).indexOf(m);
  return [...boards.values()].sort((a, b) => modeOrder(a.mode) - modeOrder(b.mode) || a.region.name.localeCompare(b.region.name));
}

/** Boards worth offering now: a generated agency whose data the host does not have (its feed broke at the last ingest) is left out. */
export const listBoards = () => deriveBoards(PROVIDERS.filter((p) => isServed(p.id)));

/** Resolve URL segments to a board, or undefined if nothing serves it. */
export function findBoard(modeSlug: string, regionId: string): Board | undefined {
  const mode = getMode(modeSlug);
  return listBoards().find((b) => b.mode === mode && b.region.id === regionId);
}
