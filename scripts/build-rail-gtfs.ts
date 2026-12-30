/**
 * Converts a commuter-rail static GTFS feed into compact JSON the API reads at
 * runtime (so there is no database and no parsing on cold start).
 *
 *   npm run data:mnr                                  # download the current feed
 *   npm run data:shoreline-east -- --zip ./gtfs.zip   # use a local copy
 *   npm run data:mnr -- --days 90                     # schedule horizon (default 60)
 *
 * Output: data/<agency>/{stops,routes,trips,services,shapes,meta}.json
 * To add an agency: add it to AGENCIES below, add an npm script, and register a provider.
 */
import AdmZip from "adm-zip";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPolyline, project, slicePolyline, type Polyline } from "../src/lib/polyline";

/** The schedule's track number; "BUS" marks a replacement bus, which has no track. */
function trackOf(raw: string | undefined): string {
  const t = (raw ?? "").trim();
  return t.toUpperCase() === "BUS" ? "" : t;
}

interface Agency {
  /** Where the feed is downloaded from; agencies without one need `--zip`. */
  url?: string;
  /** The feed is a zip of zips: read this one inside it (SEPTA publishes bus and rail separately). */
  innerZip?: string;
  /** Keep only these route ids (for a feed shared by several operators). */
  routes?: string[];
  /** Keep only routes of these GTFS route types (2 = rail), in addition to `routes`. */
  routeTypes?: string[];
  /** Leave out routes with these short names (a feed that also lists another network's routes, as NJ Transit's rail feed does its light rail). */
  dropRoutes?: string[];
  /** Stations are child platforms (MBTA): name each after its parent station and read its track from the platform. */
  platformStops?: boolean;
  /** Replace the feed's route name/color on every kept route. */
  style?: { name?: string; color?: string };
  /** Strip this from train numbers ("CTrail 4462" -> "4462"). */
  numberPrefix?: RegExp;
  /** Strip this from headsigns ("Southbound to Hartford" -> "Hartford"); with the `g` flag, every match. */
  headsignPrefix?: RegExp;
  /** Station names to use instead of the feed's, by stop id or tidied name, so a station matches the other operators'. */
  stationNames?: Record<string, string>;
  /** A shape with a gap longer than this (meters) is not real track and is rebuilt from stations. Default 600. */
  coarseGapM?: number;
  /** Route ids whose track to use for trips that have no geometry of their own. */
  trackFrom?: string[];
  /** Route display names by route id, for feeds that name routes in capitals ("PENN - WASHINGTON"). */
  routeNames?: Record<string, string>;
  /** Colors by route id, for a feed that gives every line the same one. */
  routeColors?: Record<string, string>;
  /** Regex rewrites applied to every station name before tidying ("ROCKVILLE MARC eb" -> "ROCKVILLE"). */
  stationClean?: [RegExp, string][];
  /** Stops whose name matches are not stops riders use (a yard or employee platform): left out of every trip. */
  dropStops?: RegExp;
  /** Short public names by route id (a line badge: "RL"), kept in routes.json. */
  routeShort?: Record<string, string>;
  /** Environment variable holding the key the download needs, sent as `api_key` (WMATA). Never logged. */
  apiKeyEnv?: string;
  /**
   * Key stops by their public stop_code instead of stop_id. WMATA's Metrobus ids become its stop codes on 9 December
   * 2026, so keying by code keeps the bundled stops matching the live feeds on both sides of that change.
   */
  stopKeyFromCode?: boolean;
  /** Keep each route's text color (`text` in routes.json), for lines whose badge is not white on its color. */
  routeTextColor?: boolean;
  /** Use the feed's own route_short_name as the badge ("1", "SL1"), for bus networks with hundreds of routes. */
  shortFromFeed?: boolean;
  /**
   * Only collect which stops are served, without building each trip's stop list (large bus networks: millions of
   * stop times). Only for `realtimeOnly` agencies, which keep no schedule.
   */
  scanStops?: boolean;
  /** Keep stations, routes and track but not the schedule, for operators whose trips come entirely from live feeds. */
  realtimeOnly?: boolean;
  /**
   * Keep only track inside this box [west, south, east, north], for a national feed of which only a region is shown (Amtrak):
   * a point outside it is dropped unless it is the neighbor of one inside, so a line still runs off the edge of the box.
   */
  clipTo?: [number, number, number, number];
  /** Keep only track geometry (no trips or stations), for operators whose trips come from a live feed. */
  linesOnly?: boolean;
  /**
   * Fail rather than write a schedule with no trips, so the old data is kept (the weekly refresh reports the failure).
   * For timetable-only operators in a shared feed, where a renumbered route would otherwise make every train vanish.
   */
  requireTrips?: boolean;
}

const AGENCIES: Record<string, Agency> = {
  mnr: { url: process.env.MNR_GTFS_URL ?? "https://rrgtfsfeeds.s3.amazonaws.com/gtfsmnr.zip" },
  // Long Island Rail Road: its own GTFS; live trips and positions are one MTA feed.
  lirr: {
    url: process.env.LIRR_GTFS_URL ?? "https://rrgtfsfeeds.s3.amazonaws.com/gtfslirr.zip",
    routeTextColor: true,
    // The name Amtrak uses for the same station, so each is listed once.
    stationNames: { "Penn Station": "New York Penn" },
  },
  // CTtransit's developer page (cttransit.com/about/developers) lists both: Shore Line East is route 42948 of Amtrak's
  // GTFS, and the Hartford Line has CT DOT's own feed.
  "shoreline-east": {
    url: process.env.SHORELINE_EAST_GTFS_URL ?? "https://content.amtrak.com/content/gtfs/GTFS.zip",
    routes: ["42948"],
    requireTrips: true,
    style: { name: "Shore Line East", color: "#1b7f4b" },
    stationNames: { STS: "New Haven-State St" },
    // This feed has no geometry for it, but it runs on the Northeast Corridor: borrow Northeast Regional and Acela track.
    trackFrom: ["88", "40751"],
  },
  "hartford-line": {
    url: process.env.HARTFORD_LINE_GTFS_URL ?? "https://ctrides.com/hlgtfs.zip",
    requireTrips: true,
    // The feed gives the line's color as white, which would hide its track and badge.
    style: { color: "#ea0d2a" },
    numberPrefix: /^CTrail\s+/i,
    headsignPrefix: /^(north|south)bound to /i,
    stationNames: { "New Haven Union Station": "New Haven", "State Street Station": "New Haven-State St" },
  },
  // MBTA Commuter Rail: route type 2 of the MBTA's all-modes feed, whose stops are per-track platforms.
  "mbta-cr": {
    url: process.env.MBTA_GTFS_URL ?? "https://cdn.mbta.com/MBTA_GTFS.zip",
    routeTypes: ["2"],
    platformStops: true,
    // Match the names Amtrak (Amtraker) uses for the same stations, so each is listed once; Kingston, MA is not Kingston, RI.
    stationNames: {
      "South Station": "Boston South",
      "North Station": "Boston North",
      "Back Bay": "Boston Back Bay",
      "Route 128": "Westwood-Route 128",
      "Anderson/Woburn": "Woburn-Anderson",
      Kingston: "Kingston MA",
    },
    coarseGapM: 5_000,
  },
  // MARC (Maryland commuter rail): trip updates and vehicle positions are separate feeds, trip ids match the schedule.
  marc: {
    url: process.env.MARC_GTFS_URL ?? "https://feeds.mta.maryland.gov/gtfs/marc",
    numberPrefix: /^Train\s+/i,
    coarseGapM: 5_000,
    routeNames: { "11704": "Brunswick Line", "11705": "Penn Line", "11706": "Camden Line" },
    // Stations are named per direction and operator ("ROCKVILLE MARC eb"); Amtrak's names for shared ones.
    stationClean: [
      [/\s+MARC(\s+Washington)?(\s+(eb|wb|nb|sb))?$/i, ""],
      [/\s+(W VA|MD)$/i, ""],
    ],
    stationNames: { "Union Station": "Washington Union", "Penn Station": "Baltimore Penn", "Bwi Rail Station": "Baltimore Airport" },
  },
  // Virginia Railway Express: child stops are numbered tracks under a named station.
  vre: {
    url: process.env.VRE_GTFS_URL ?? "https://gtfs.vre.org/containercdngtfsupload/google_transit.zip",
    platformStops: true,
    coarseGapM: 5_000,
    stationNames: { "Union Station": "Washington Union", "L Enfant": "L'Enfant" },
  },
  // SEPTA Regional Rail (Philadelphia and its suburbs, to Trenton, Wilmington, Newark DE and Doylestown): the rail zip
  // inside SEPTA's outer zip. Its live feeds carry trip, position and delay for each train that is running.
  "septa-rail": {
    url: process.env.SEPTA_GTFS_URL ?? "https://github.com/septadev/GTFS/releases/latest/download/gtfs_public.zip",
    innerZip: "google_rail.zip",
    routeTypes: ["2"],
    // SEPTA gives all thirteen lines one color; a diagram needs them apart (each reads 4.5:1 or better with white text).
    routeColors: {
      AIR: "#6d4c9f", CHE: "#0b7a5a", CHW: "#1f6aa5", CYN: "#8a5a2b", FOX: "#b3306a", LAN: "#b45309", MED: "#00778b",
      NOR: "#2f7d32", PAO: "#a12d2d", TRE: "#1d4e89", WAR: "#4a5ab9", WIL: "#7a5c00", WTR: "#5f6b7a",
    },
    // Match the names Amtrak (Amtraker) uses for the same stations, so each is listed once.
    stationNames: {
      "Gray 30th St Station": "Philadelphia 30th Street",
      "Trenton Transit Center": "Trenton",
      "Newark DE": "Newark",
      "North Philadelphia Amtrak": "Philadelphia North",
    },
    coarseGapM: 5_000,
  },
  // NJ Transit commuter rail: RailData's own schedule (a public GET), whose trip ids its live feeds use (the website's
  // rail_data.zip has the same ids). It also lists the light rail lines and their stations, with no trips: they have their own
  // provider. Stations take the names Amtrak, SEPTA and the LIRR use for the same ones, so each is listed once.
  njt: {
    url: process.env.NJT_RAIL_GTFS_URL ?? "https://raildata.njtransit.com/api/GTFSRT/getGTFS",
    dropRoutes: ["HBLR", "NLR", "RVLN"],
    stationNames: {
      "New York Penn Station": "New York Penn",
      "Newark Penn Station": "Newark Penn",
      "Newark Airport Railroad Station": "Newark Airport",
      "Trenton Transit Center": "Trenton",
      "30th St. Phl.": "Philadelphia 30th Street",
      "Princeton Jct.": "Princeton Junction",
      "Secaucus Upper Level": "Secaucus Junction",
      "Secaucus Lower Level": "Secaucus Junction",
      "Jersey Ave.": "Jersey Avenue",
      "Edison Station": "Edison",
      Msu: "Montclair State University",
      "Newark Broad St": "Newark Broad Street",
      "Wayne/Route 23 Transit Center [rr]": "Wayne-Route 23",
      Hohokus: "Ho-Ho-Kus",
      "Middletown Nj": "Middletown NJ",
      "Middletown Ny": "Middletown NY",
      "Meadowlands Rail Station": "Meadowlands",
      "Ramsey Route 17 Station": "Ramsey Route 17",
    },
    coarseGapM: 5_000,
  },
  // NJ Transit light rail (Hudson-Bergen, Newark, River LINE): route type 0 of the bus API's schedule (`GTFSG2`, a public
  // GET), which the bus API's live feed matches. Its trip updates give predictions for some trips and no vehicle reports a
  // position, so the timetable is kept and trains are placed by it where there is no prediction.
  "njt-light-rail": {
    url: process.env.NJT_BUS_GTFS_URL ?? "https://pcsdata.njtransit.com/api/GTFSG2/getGTFS",
    routeTypes: ["0"],
    routeShort: { HBLR: "HBLR", NLR: "NLR", RvLN: "RL" },
    routeNames: { HBLR: "Hudson-Bergen Light Rail", NLR: "Newark Light Rail", RvLN: "River LINE" },
    // The bus feed gives none; these are the rail feed's, with Newark's blue darkened to read 4.5:1 with white text.
    routeColors: { HBLR: "#008080", NLR: "#0076A3", RvLN: "#00008B" },
    stationClean: [[/\s+(LIGHT RAIL STA(TION)?|HBLR STATION|LIGHT RAIL (ARRIVAL|DEPARTURE))$/i, ""]],
    headsignPrefix: /^(NLR|RvLN)\s+|\s+(LIGHT RAIL )?STATION$/gi, // "NLR PENN STATION" -> "PENN"
    stationNames: {
      "Penn Station": "Newark Penn",
      Penn: "Newark Penn",
      "Hoboken Terminal": "Hoboken",
      "Trenton Transit Center": "Trenton",
      "Broad Street": "Newark Broad Street",
      "Broad St": "Newark Broad Street",
      "Broad St Via Penn": "Newark Broad Street via Penn",
      "Grove St Via Penn": "Grove Street via Penn",
      "Walter Rand Transportation Ctr": "Walter Rand Transportation Center",
      "Walter Rand Transp Cent": "Walter Rand Transportation Center",
      "Pennsauken Rt 73": "Route 73/Pennsauken",
      "Mlk Drive": "MLK Drive",
      "Njpac/Centre Street": "NJPAC/Centre Street",
      "Burlington Towne Ctr": "Burlington Towne Centre",
      "Liberty State Park-Ride": "Liberty State Park",
      "Bergenline Ave": "Bergenline Avenue",
    },
    coarseGapM: 5_000,
  },
  // NJ Transit buses: the bus API's schedule (`GTFSG2`), whose trip ids its live feeds use. The website's bus_data.zip numbers
  // trips and routes differently, so nothing live matches it. Every trip is live (GPS), so only stops, routes and track are kept.
  "njt-bus": {
    url: process.env.NJT_BUS_GTFS_URL ?? "https://pcsdata.njtransit.com/api/GTFSG2/getGTFS",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  // New England buses with public live feeds. Every trip is live (GPS), so only stops, routes and track are kept.
  cttransit: {
    url: process.env.CTTRANSIT_GTFS_URL ?? "https://www.cttransit.com/sites/default/files/gtfs/googlect_transit.zip",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  norwalk: {
    url: process.env.NORWALK_GTFS_URL ?? "https://mystop.norwalktransit.com/InfoPoint/gtfs-zip.ashx",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  hart: {
    url: process.env.HART_GTFS_URL ?? "https://passio3.com/hart/passioTransit/gtfs/google_transit.zip",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  // Portland's feed names a vehicle's trip but not its route, so trips are kept to look the route up.
  "portland-me": {
    url: process.env.PORTLAND_ME_GTFS_URL ?? "https://gtfs.gptd.cadavl.com/GPTD/GTFS/GTFS_GPTD.zip",
    routeTypes: ["3"],
    shortFromFeed: true,
    routeTextColor: true,
    coarseGapM: 1e9,
  },
  // Mid-Atlantic systems with public live feeds. Every trip is live (GPS), so only stops, routes and track are kept.
  "prt-bus": {
    url: process.env.PRT_GTFS_URL ?? "https://www.portauthority.org/developerresources/GTFS.zip",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  "prt-rail": {
    url: process.env.PRT_GTFS_URL ?? "https://www.portauthority.org/developerresources/GTFS.zip",
    routeTypes: ["1", "7"], // the T (Blue, Red, Silver lines) and the two inclines,
    realtimeOnly: true,
    shortFromFeed: true,
    platformStops: true,
    routeTextColor: true,
    coarseGapM: 5_000,
  },
  "fairfax-connector": {
    url: process.env.FAIRFAX_CONNECTOR_GTFS_URL ?? "https://www.fairfaxcounty.gov/connector/sites/connector/files/Assets/connector_gtfs.zip",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  "dash": {
    url: process.env.DASH_GTFS_URL ?? "https://www.dashbus.com/google_transit.zip",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  "lanta": {
    url: process.env.LANTA_GTFS_URL ?? "https://realtimelanta.availtec.com/InfoPoint/gtfs-zip.ashx",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  "barta": {
    url: process.env.BARTA_GTFS_URL ?? "https://busfinder.bartabus.com/InfoPoint/gtfs-zip.ashx",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  "red-rose": {
    url: process.env.RED_ROSE_GTFS_URL ?? "https://busfinder.redrosetransit.com/Infopoint/gtfs-zip.ashx",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  "rabbittransit": {
    url: process.env.RABBITTRANSIT_GTFS_URL ?? "https://realtime.rabbittransit.org/InfoPoint/GTFS-Zip.ashx",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  // NYC Ferry: live vessel positions and trip updates are public, so only landings, routes and track are kept. The
  // Rockaway shuttle buses in the same feed (route type 3) are not ferries.
  "nyc-ferry": {
    url: process.env.NYC_FERRY_GTFS_URL ?? "https://nycferry.connexionz.net/rtt/public/resource/gtfs.zip",
    routeTypes: ["4"],
    coarseGapM: 1e9, // the operator's own route lines; never redrawn as straight lines between landings (those cross land)
    // Its live feeds name a trip but not its route, so the schedule's trips are kept to look the route up.
    shortFromFeed: true,
    routeTextColor: true,
  },
  // NY Waterway (Hudson River ferries, NJ to Manhattan): the same public feeds as NYC Ferry, whose vessels name no trip, so
  // trips (and so routes) are kept to join on.
  nywaterway: {
    url: process.env.NY_WATERWAY_GTFS_URL ?? "https://nywaterway.connexionz.net/rtt/public/resource/gtfs.zip",
    routeTypes: ["4"],
    coarseGapM: 1e9,
    routeTextColor: true,
    shortFromFeed: true,
  },
  // Timetable-only boats: SeaStreak (NYC, New Jersey and the Hamptons) and the Statue of Liberty ferries.
  seastreak: { url: process.env.SEASTREAK_GTFS_URL ?? "https://seastreak.com/api/transit/google_transit.zip", coarseGapM: 1e9, routeTextColor: true, shortFromFeed: true },
  "statue-ferries": { url: process.env.STATUE_FERRIES_GTFS_URL ?? "https://www.nps.gov/external-resources/gtfs/stli/statue-of-liberty-ferries.zip", coarseGapM: 1e9, routeTextColor: true, shortFromFeed: true },
  // The Roosevelt Island Tram: no live feed, so the timetable is kept and cars are placed by it.
  "roosevelt-tram": {
    url: process.env.ROOSEVELT_TRAM_GTFS_URL ?? "https://data.trilliumtransit.com/gtfs/rooseveltisland-ny-us/rooseveltisland-ny-us.zip",
    routes: ["10092"], // the tram; the island's shuttle buses are not part of this
    coarseGapM: 1e9,
    routeTextColor: true,
    shortFromFeed: true,
  },
  // The Staten Island Ferry (NYC DOT): no live feed, so the timetable is kept and boats are placed by it.
  "nyc-sif": {
    url: process.env.SI_FERRY_GTFS_URL ?? "https://data.cityofnewyork.us/download/b57i-ri22/application%2Fx-zip-compressed",
    routeTypes: ["4"],
    routeShort: { SIF: "SI" },
    routeTextColor: true,
    coarseGapM: 1e9, // the route is one crossing; the feed's own shapes are its track
  },
  // Boston Harbor ferries (route type 4 of the MBTA's all-modes feed), live from the MBTA's feeds.
  "mbta-ferry": {
    url: process.env.MBTA_GTFS_URL ?? "https://cdn.mbta.com/MBTA_GTFS.zip",
    routeTypes: ["4"],
    realtimeOnly: true,
    shortFromFeed: true,
    routeTextColor: true,
    coarseGapM: 1e9,
    // The feed gives every ferry one color and long names; a map needs them apart (each reads 4.5:1 with white text).
    routeShort: { "Boat-F1": "HI", "Boat-F2H": "HU", "Boat-F4": "CH", "Boat-EastBoston": "EB", "Boat-Lynn": "LY", "Boat-F6": "WI", "Boat-F7": "QU", "Boat-F8": "WQ", "Boat-F10": "HL" },
    routeColors: { "Boat-F1": "#00778b", "Boat-F2H": "#1d4e89", "Boat-F4": "#6d4c9f", "Boat-EastBoston": "#0b7a5a", "Boat-Lynn": "#a12d2d", "Boat-F6": "#b45309", "Boat-F7": "#2f7d32", "Boat-F8": "#b3306a", "Boat-F10": "#5f6b7a" },
    stationClean: [[/ - Gate \d\w?$/, ""]], // Long Wharf (North) has a gate per route, but it is one landing
  },
  // The T's buses: every trip is live (GPS), so only stops, routes and track are kept.
  "mbta-bus": {
    url: process.env.MBTA_GTFS_URL ?? "https://cdn.mbta.com/MBTA_GTFS.zip",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9, // bus shapes are dense; never rebuild one from stops
  },
  // Metrobus (Washington): needs the same WMATA key as Metrorail. Vehicles report their trip, so no join is needed.
  "wmata-bus": {
    url: process.env.WMATA_BUS_GTFS_URL ?? "https://api.wmata.com/gtfs/bus-gtfs-static.zip",
    apiKeyEnv: "WMATA_API_KEY",
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9,
    stopKeyFromCode: true,
  },
  // NYC buses: MTA publishes one static feed per borough plus the MTA Bus Company's (each lists every NYCT route but
  // only its own trips), so scripts/build-mta-bus.ts builds each with this entry and merges them. Live data is the
  // BusTime GTFS-Realtime feed (needs MTA_BUSTIME_KEY); its route ids match these.
  "mta-bus": {
    routeTypes: ["3"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9,
  },
  // SEPTA's Metro (Philadelphia): the Market-Frankford Line (L), Broad Street Line (B, with its express and local
  // patterns) and the Norristown High Speed Line (M), from the bus zip. SEPTA publishes almost no live positions for
  // them, so the timetable is kept and trains are placed by it.
  "septa-metro": {
    url: process.env.SEPTA_GTFS_URL ?? "https://github.com/septadev/GTFS/releases/latest/download/gtfs_public.zip",
    innerZip: "google_bus.zip",
    routeTypes: ["1"],
    routeTextColor: true,
    routeShort: { L1: "L", B1: "B", B2: "B", B3: "B", M1: "M" },
    // One station has a platform per pattern ("Olney Transit Center - B1"); two entries are not stations at all.
    stationClean: [[/ - B\d( & B\d)?$/, ""]],
    dropStops: /^(Employee Platform|End of WB trip)/,
    coarseGapM: 5_000,
  },
  // SEPTA's buses and trolleys (Philadelphia): an outer zip holds google_bus.zip. Vehicles report a position but only
  // some a trip, so the live feeds are joined by vehicle id.
  "septa-bus": {
    url: process.env.SEPTA_GTFS_URL ?? "https://github.com/septadev/GTFS/releases/latest/download/gtfs_public.zip",
    innerZip: "google_bus.zip",
    routeTypes: ["3", "0", "11"],
    realtimeOnly: true,
    shortFromFeed: true,
    scanStops: true,
    routeTextColor: true,
    coarseGapM: 1e9,
  },
  // The T's subway: every trip is live (GPS), so only stations, lines and track are kept.
  "mbta-subway": {
    url: process.env.MBTA_GTFS_URL ?? "https://cdn.mbta.com/MBTA_GTFS.zip",
    routeTypes: ["0", "1"],
    platformStops: true,
    coarseGapM: 5_000,
    realtimeOnly: true,
    routeShort: { Red: "RL", Orange: "OL", Blue: "BL", Mattapan: "M", "Green-B": "B", "Green-C": "C", "Green-D": "D", "Green-E": "E" },
  },
  // Washington's Metrorail: live trains and arrivals come from WMATA's GTFS-Realtime feeds, so only stations
  // (platforms are named after their parent station), lines and track are kept. The download needs WMATA_API_KEY.
  wmata: {
    url: process.env.WMATA_GTFS_URL ?? "https://api.wmata.com/gtfs/rail-gtfs-static.zip",
    apiKeyEnv: "WMATA_API_KEY",
    routeTypes: ["1"],
    platformStops: true,
    realtimeOnly: true,
    routeTextColor: true,
    routeShort: { RED: "RD", ORANGE: "OR", BLUE: "BL", YELLOW: "YL", GREEN: "GR", SILVER: "SV" },
  },
  // Track for Amtrak's Northeast trains (Amtraker supplies the trips): Northeast Regional, Acela, Keystone,
  // Hartford Line, Vermonter, Empire Service, Adirondack, Carolinian, Palmetto.
  amtrak: {
    url: process.env.AMTRAK_GTFS_URL ?? "https://content.amtrak.com/content/gtfs/GTFS.zip",
    // Every train that runs in the Northeast: the corridor, New England, upstate New York, the Pennsylvanian, and the long-distance trains through Virginia.
    routes: ["88", "40751", "94", "41042", "41044", "90", "36921", "95", "85", "69", "31849", "68", "81", "61", "64", "58", "36949", "42947", "42994", "36923", "77"],
    style: { color: "#4a6fa5" },
    // Amtrak shapes are sparse on straight stretches; they are still the real alignment, so keep them.
    coarseGapM: 20_000,
    linesOnly: true,
    // Only the Northeast is shown, so the long-distance routes are cut where they leave it (Chicago to Albany, and so on).
    clipTo: [-81.5, 36.4, -66.5, 47.5],
  },
};

/** "NEW HAVEN UNION STATION" -> "New Haven Union Station", "COOPER STREET/RUTGERS" -> "Cooper Street/Rutgers"; names already in mixed case are left alone. */
function tidyName(name: string): string {
  const n = name.trim().replace(/\s+Amtrak Station$/i, "");
  return n === n.toUpperCase() ? n.toLowerCase().replace(/(^|[\s/-])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase()) : n;
}
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

type Row = Record<string, string>;

function parseCsv(text: string): Row[] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const header = rows.shift()?.map((h) => h.replace(/^﻿/, "")) ?? [];
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

/** Douglas-Peucker on [lat, lon] points, tolerance in meters (local flat-earth projection). */
function simplify(points: [number, number][], toleranceM: number): [number, number][] {
  if (points.length < 3) return points;
  const lat0 = points[0]![0];
  const kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110_540;
  const xy = points.map(([la, lo]) => [lo * kx, la * ky] as const);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = xy[a]!;
    const [bx, by] = xy[b]!;
    const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
    let worst = -1;
    let worstD = toleranceM;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = xy[i]!;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len2)) : 0;
      const d = Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay)));
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Largest gap between consecutive shape points, in meters. Coarse shapes are chords, not track. */
function maxGapMeters(points: [number, number][]): number {
  let max = 0;
  for (let i = 1; i < points.length; i++) {
    const dy = (points[i]![0] - points[i - 1]![0]) * 110_540;
    const dx = (points[i]![1] - points[i - 1]![1]) * 111_320 * Math.cos((points[i]![0] * Math.PI) / 180);
    max = Math.max(max, Math.hypot(dx, dy));
  }
  return max;
}

/** Some schedule shapes have a handful of points over tens of km. Anything with a gap beyond this is not track. */
const COARSE_GAP_M = 600;

function minutes(hms: string): number {
  const [h = "0", m = "0", s = "0"] = hms.split(":");
  return Math.round((Number(h) * 3600 + Number(m) * 60 + Number(s)) / 60);
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10).replaceAll("-", "");
}

async function loadZip(url: string | undefined, local: string | undefined, apiKeyEnv?: string): Promise<AdmZip> {
  if (local) return new AdmZip(readFileSync(local));
  if (!url) throw new Error("No download URL for this agency; pass --zip <file> (or set its *_GTFS_URL variable)");
  const key = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
  if (apiKeyEnv && !key) throw new Error(`Set ${apiKeyEnv} to download this feed, or pass --zip <file>`);
  const res = await fetch(url, { headers: key ? { api_key: key } : {} });
  if (!res.ok) throw new Error(`Failed to download ${url}: ${res.status}`);
  return new AdmZip(Buffer.from(await res.arrayBuffer()));
}

const arg = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Every date from `a` to `b` (YYYYMMDD, inclusive) on one of the given weekdays (0 = Sunday). */
function datesBetween(a: string, b: string, weekdays: Set<number>): string[] {
  const parse = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6, 8)));
  const out: string[] = [];
  for (let t = parse(a); t <= parse(b); t += 86_400_000) {
    if (weekdays.has(new Date(t).getUTCDay())) out.push(ymd(new Date(t)));
  }
  return out;
}

const WEEKDAY_COLUMNS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

async function main() {
  const args = process.argv.slice(2);
  const agencyId = args[0] ?? "";
  // A known agency, or (for a catalog agency the ingestion job is building) options given as JSON.
  const given = arg(args, "--options");
  const agency = AGENCIES[agencyId] ?? (given ? (JSON.parse(given) as Agency) : undefined);
  if (!agency) throw new Error(`Usage: build-rail-gtfs <${Object.keys(AGENCIES).join("|")}> [--zip file] [--days n] [--out dir] [--options json]`);
  const days = Number(arg(args, "--days") ?? 60);
  const OUT_DIR = arg(args, "--out") ?? join(ROOT, "data", agencyId); // --out: build into another folder (used to merge several feeds)

  const outer = await loadZip(agency.url, arg(args, "--zip"), agency.apiKeyEnv);
  const zip = agency.innerZip ? new AdmZip(outer.getEntry(agency.innerZip)!.getData()) : outer;
  const optional = (name: string) => {
    const entry = zip.getEntry(name);
    return entry ? parseCsv(entry.getData().toString("utf8")) : [];
  };
  /** Rows whose first column is in `keep`; skips the rest before parsing (stop_times can be 100+ MB). */
  const readFiltered = (name: string, keep: Set<string>) => {
    const text = zip.getEntry(name)!.getData().toString("utf8");
    const out: string[] = [text.slice(0, text.indexOf("\n"))];
    for (let at = text.indexOf("\n") + 1; at > 0 && at < text.length; ) {
      const end = text.indexOf("\n", at);
      const line = text.slice(at, end < 0 ? text.length : end);
      const first = line.slice(0, line.indexOf(","));
      if (keep.has(first.startsWith('"') ? first.slice(1, -1) : first)) out.push(line); // some feeds quote every field (LIRR)
      at = end < 0 ? text.length : end + 1;
    }
    return parseCsv(out.join("\n"));
  };
  const read = (name: string) => {
    if (!zip.getEntry(name)) throw new Error(`${name} missing from GTFS feed`);
    return optional(name);
  };

  const routeRows = read("routes.txt").filter(
    (r) =>
      (!agency.routes || agency.routes.includes(r.route_id!)) &&
      (!agency.routeTypes || agency.routeTypes.includes(r.route_type!)) &&
      !agency.dropRoutes?.includes(r.route_short_name!),
  );
  const keptRoutes = new Set(routeRows.map((r) => r.route_id!));
  const filtered = !!(agency.routes || agency.routeTypes || agency.dropRoutes || agency.platformStops); // a shared feed lists every operator's routes and stations

  const stopRows = read("stops.txt");
  /** The key a stop is saved under: its stop_code for `stopKeyFromCode` agencies, else its stop_id. */
  const stopKey = (s: Record<string, string | undefined>): string => (agency.stopKeyFromCode && s.stop_code?.trim()) || s.stop_id!;
  const stopById = new Map(stopRows.map((s) => [s.stop_id!, s]));
  /** The track a child platform serves ("Track 2" -> "2"), where the feed names platforms that way. */
  const platformTrack = (stopId: string): string => {
    const s = stopById.get(stopId);
    if (!agency.platformStops || !s) return "";
    if (/track/i.test(s.platform_name ?? "")) return (s.platform_code ?? "").trim();
    return s.parent_station && /^\d+$/.test(s.stop_name!.trim()) ? s.stop_name!.trim() : ""; // VRE names its platforms by track
  };

  const today = new Date();
  const from = ymd(new Date(today.getTime() - 2 * 86_400_000));
  const to = ymd(new Date(today.getTime() + days * 86_400_000));

  // The dates each service id runs on, inside the horizon. The realtime feed's trip ids are
  // opaque, so trips are matched on train number + service date; this is what makes that possible.
  // Feeds list dates in calendar_dates.txt, in calendar.txt weekly patterns, or both (with exceptions).
  const datesByService = new Map<string, Set<string>>();
  for (const r of optional("calendar.txt")) {
    const weekdays = new Set(WEEKDAY_COLUMNS.flatMap((col, day) => (r[col] === "1" ? [day] : [])));
    const dates = datesBetween(r.start_date! > from ? r.start_date! : from, r.end_date! < to ? r.end_date! : to, weekdays);
    datesByService.set(r.service_id!, new Set(dates));
  }
  for (const r of optional("calendar_dates.txt")) {
    if (r.date! < from || r.date! > to) continue;
    const set = datesByService.get(r.service_id!) ?? new Set<string>();
    if (r.exception_type === "1") set.add(r.date!);
    else if (r.exception_type === "2") set.delete(r.date!);
    datesByService.set(r.service_id!, set);
  }
  const services: string[] = [];
  const serviceIndex = new Map<string, number>();

  // Track geometry, simplified to ~8 m. Trips point at a shape by index so estimated positions
  // can follow the rails instead of cutting straight between stations.
  const rawShapes = new Map<string, [number, number, number][]>();
  for (const s of optional("shapes.txt")) {
    const list = rawShapes.get(s.shape_id!) ?? [];
    list.push([Number(s.shape_pt_sequence), Number(s.shape_pt_lat), Number(s.shape_pt_lon)]);
    rawShapes.set(s.shape_id!, list);
  }
  const shapes: { routeId: string; pts: number[]; coarse?: boolean }[] = [];
  const shapeIndex = new Map<string, number>(); // by simplified geometry, so duplicates share one entry
  const shapeIndexById = new Map<string, number>();
  const coarse = new Set<number>(); // shapes with no real track geometry

  // Track borrowed from other routes of the same feed, for trips with no geometry.
  const borrowed: Polyline[] = [];
  const borrowedIds = new Set(read("trips.txt").filter((t) => agency.trackFrom?.includes(t.route_id!)).map((t) => t.shape_id!));
  for (const id of borrowedIds) {
    const raw = (rawShapes.get(id) ?? []).sort((a, b) => a[0] - b[0]).map(([, la, lo]) => [la, lo] as [number, number]);
    const flat = simplify(raw, 8).flatMap(([la, lo]) => [la, lo]);
    if (flat.length >= 4) borrowed.push(createPolyline(flat));
  }

  // trip_id -> [trainNumber, routeId, headsign, direction, stopTimes, serviceIndex, shapeIndex]
  const trips: Record<string, [string, string, string, number, string, number, number]> = {};
  const tidyHeadsign = (h: string) => {
    const name = tidyName(h.replace(agency.headsignPrefix ?? "", ""));
    return agency.stationNames?.[name] ?? name;
  };
  for (const t of read("trips.txt")) {
    if (!keptRoutes.has(t.route_id!)) continue;
    const dates = datesByService.get(t.service_id!);
    if (!dates?.size) continue;
    let idx = serviceIndex.get(t.service_id!);
    if (idx === undefined) {
      idx = services.push([...dates].sort().join(",")) - 1;
      serviceIndex.set(t.service_id!, idx);
    }
    let shape = shapeIndexById.get(t.shape_id!);
    if (shape === undefined) {
      const raw = (rawShapes.get(t.shape_id!) ?? []).sort((a, b) => a[0] - b[0]).map(([, la, lo]) => [la, lo] as [number, number]);
      if ((raw.length >= 2 && maxGapMeters(raw) > (agency.coarseGapM ?? COARSE_GAP_M)) || (raw.length < 2 && agency.trackFrom)) {
        // Not real track geometry: build this line from the trip's own station sequence once stop times are read.
        shape = shapes.push({ routeId: t.route_id!, pts: [], coarse: true }) - 1;
        coarse.add(shape);
      } else {
        const pts = simplify(raw, 8);
        const flat = pts.flatMap(([la, lo]) => [Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5]);
        const key = `${t.route_id}:${flat.join(",")}`;
        shape = flat.length < 4 ? -1 : (shapeIndex.get(key) ?? shapes.push({ routeId: t.route_id!, pts: flat }) - 1);
        shapeIndex.set(key, shape);
      }
      shapeIndexById.set(t.shape_id!, shape);
    }
    trips[t.trip_id!] = [(t.trip_short_name ?? "").replace(agency.numberPrefix ?? "", ""), t.route_id!, tidyHeadsign(t.trip_headsign!), Number(t.direction_id), "", idx, shape];
  }

  const scanned = new Set<string>(); // stops served, for `scanStops` agencies
  if (agency.scanStops) {
    const keep = new Set(Object.keys(trips));
    const text = zip.getEntry("stop_times.txt")!.getData().toString("utf8");
    const header = text.slice(0, text.indexOf("\n")).split(",");
    const stopCol = header.indexOf("stop_id");
    for (let at = text.indexOf("\n") + 1; at > 0 && at < text.length; ) {
      const end = text.indexOf("\n", at);
      const line = text.slice(at, end < 0 ? text.length : end);
      // trip ids and stop ids contain no commas in the feeds this is used for
      const cols = line.split(",");
      if (keep.has(cols[0]!)) scanned.add(cols[stopCol]!);
      at = end < 0 ? text.length : end + 1;
    }
  }
  const byTrip = new Map<string, { seq: number; stop: string; arr: number; dep: number; track: string }[]>();
  for (const st of agency.scanStops ? [] : readFiltered("stop_times.txt", new Set(Object.keys(trips)))) {
    if (agency.dropStops?.test(stopById.get(st.stop_id!)?.stop_name ?? "")) continue;
    if (!trips[st.trip_id!]) continue;
    const list = byTrip.get(st.trip_id!) ?? [];
    list.push({
      seq: Number(st.stop_sequence),
      stop: st.stop_id!,
      arr: minutes(st.arrival_time!),
      dep: minutes(st.departure_time!),
      track: trackOf(st.track) || platformTrack(st.stop_id!),
    });
    byTrip.set(st.trip_id!, list);
  }
  for (const [id, list] of byTrip) {
    list.sort((a, b) => a.seq - b.seq);
    // "stopId@arrivalMin[-departureMin][#track]": the departure when the train dwells, the scheduled track if known.
    trips[id]![4] = list
      .map((s) => `${s.stop}@${s.arr}${s.dep !== s.arr ? `-${s.dep}` : ""}${s.track ? `#${s.track}` : ""}`)
      .join(";");
  }
  if (!agency.scanStops) for (const id of Object.keys(trips)) if (!trips[id]![4]) delete trips[id];

  const stops: Record<string, [string, number, number]> = {};
  const served = agency.scanStops ? scanned : new Set([...byTrip.values()].flatMap((list) => list.map((s) => s.stop)));
  for (const s of stopRows) {
    if (filtered && !served.has(s.stop_id!)) continue;
    const parent = agency.platformStops ? stopById.get(s.parent_station ?? "") : undefined;
    const name = tidyName((agency.stationClean ?? []).reduce((n, [re, to]) => n.replace(re, to), (parent ?? s).stop_name!));
    stops[stopKey(s)] = [agency.stationNames?.[s.stop_id!] ?? agency.stationNames?.[name] ?? name, Number(s.stop_lat), Number(s.stop_lon)];
  }

  // Coarse shapes have no real geometry. Rebuild them from the stations the longest trip on them serves,
  // but follow real track wherever it exists: a branch shares its trunk's rails (Waterbury trains leave
  // Bridgeport on the New Haven Line), so each hop between two stations is cut from a detailed shape that
  // passes through both. Only stretches no detailed shape covers fall back to a straight segment.
  const detailed: Polyline[] = [...shapes.filter((s) => !s.coarse && s.pts.length >= 4).map((s) => createPolyline(s.pts)), ...borrowed];
  const SNAP_M = 150;
  const hop = (a: { lat: number; lon: number }, b: { lat: number; lon: number }): number[] => {
    let best: { cost: number; piece: number[] } | undefined;
    for (const line of detailed) {
      const pa = project(line, a);
      const pb = project(line, b);
      const cost = pa.offMeters + pb.offMeters;
      if (pa.offMeters <= SNAP_M && pb.offMeters <= SNAP_M && Math.abs(pa.along - pb.along) > 50 && (!best || cost < best.cost)) {
        best = { cost, piece: slicePolyline(line, pa.along, pb.along) };
      }
    }
    return best?.piece ?? [a.lat, a.lon, b.lat, b.lon];
  };

  const longest = new Map<number, { stops: number; id: string }>();
  for (const [id, t] of Object.entries(trips)) {
    if (!coarse.has(t[6])) continue;
    const n = t[4].split(";").length;
    if (n > (longest.get(t[6])?.stops ?? 0)) longest.set(t[6], { stops: n, id });
  }
  for (const [idx, { id }] of longest) {
    const seq = trips[id]![4]
      .split(";")
      .map((p) => stops[p.split("@")[0]!])
      .filter((s): s is [string, number, number] => !!s)
      .map(([, lat, lon]) => ({ lat, lon }));
    const flat: number[] = [];
    for (let i = 0; i + 1 < seq.length; i++) {
      const piece = hop(seq[i]!, seq[i + 1]!);
      // Pieces share their end points; drop the repeated one.
      flat.push(...(flat.length >= 2 && flat[flat.length - 2] === piece[0] && flat[flat.length - 1] === piece[1] ? piece.slice(2) : piece));
    }
    const pts: [number, number][] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) pts.push([flat[i]!, flat[i + 1]!]);
    shapes[idx]!.pts = simplify(pts, 8).flatMap(([la, lo]) => [Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5]);
  }

  const routes: Record<string, { name: string; color: string; short?: string; text?: string }> = {};
  for (const r of routeRows) {
    routes[r.route_id!] = {
      name: agency.style?.name ?? agency.routeNames?.[r.route_id!] ?? tidyName(r.route_long_name || r.route_short_name!),
      color: agency.style?.color ?? agency.routeColors?.[r.route_id!] ?? `#${r.route_color || "0b5ea8"}`,
      ...(agency.shortFromFeed ? { short: r.route_short_name || (r.route_long_name ?? "").split(/[ -]/)[0] || r.route_id! } : {}),
      ...(agency.routeShort?.[r.route_id!] ? { short: agency.routeShort[r.route_id!] } : {}), // a chosen badge beats the feed's
      ...(agency.routeTextColor && r.route_text_color ? { text: `#${r.route_text_color}` } : {}),
    };
  }

  // A feed that no longer has this agency's trips (a renumbered route, a timetable not published yet) must not replace
  // the bundled schedule with an empty one: fail instead, so the weekly refresh keeps the old data.
  if (agency.requireTrips && Object.keys(trips).length === 0) {
    throw new Error(`No trips for ${agencyId} in the next ${days} days of this feed; the bundled data was left unchanged`);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const write = (name: string, data: unknown) => writeFileSync(join(OUT_DIR, name), JSON.stringify(data) + "\n");
  write("stops.json", agency.linesOnly ? {} : stops);
  write("routes.json", routes);
  write("trips.json", agency.linesOnly || agency.realtimeOnly ? {} : trips);
  write("services.json", agency.linesOnly || agency.realtimeOnly ? [] : services);
  if (agency.clipTo) {
    const [w, s, e, n] = agency.clipTo;
    const inside = (la: number, lo: number) => lo >= w && lo <= e && la >= s && la <= n;
    const kept = shapes.flatMap((sh) => {
      const idx = Array.from({ length: sh.pts.length / 2 }, (_, i) => i);
      const keep = idx.filter((i) => inside(sh.pts[2 * i]!, sh.pts[2 * i + 1]!) || (i > 0 && inside(sh.pts[2 * i - 2]!, sh.pts[2 * i - 1]!)) || (i < idx.length - 1 && inside(sh.pts[2 * i + 2]!, sh.pts[2 * i + 3]!)));
      return keep.length >= 2 ? [{ ...sh, pts: keep.flatMap((i) => [sh.pts[2 * i]!, sh.pts[2 * i + 1]!]) }] : [];
    });
    shapes.length = 0;
    shapes.push(...kept);
  }
  write("shapes.json", shapes);
  write("meta.json", {
    source: agency.url ?? arg(args, "--zip") ?? "local file",
    generatedOn: ymd(today),
    horizon: { from, to },
    tripCount: agency.linesOnly || agency.realtimeOnly ? 0 : Object.keys(trips).length,
  });
  console.log(`Wrote ${Object.keys(trips).length} trips, ${Object.keys(stops).length} stops to ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
