import type { transit_realtime as rt } from "gtfs-realtime-bindings";
import type { FeedRequest } from "../gtfs/feed";

/**
 * NJ Transit's developer APIs. Each feed is a POST of a session token, which a POST of the developer login gets. One login
 * (`NJT_USERNAME`, `NJT_PASSWORD`) works for both. It is read on the server only, when a token is needed: it is never logged,
 * put in an error or a URL, or sent to the browser. Errors name only the API.
 */
export interface NjtApi {
  /** Named in errors and on the status page. */
  label: string;
  base: string;
  /** The sign-in endpoint: RailData calls it `getToken`, the bus API `authenticateUser`. */
  login: string;
}

/** Where NJ Transit publishes its developer data and terms; credited by the rail, light rail and bus providers. */
export const NJT_ATTRIBUTION_URL = "https://www.njtransit.com/developer-tools";

/** Commuter rail. RailData limits how many tokens an account may get a day, so a token is kept until a feed rejects it. */
export const NJT_RAIL_API: NjtApi = {
  label: "NJ Transit RailData",
  base: process.env.NJT_RAIL_BASE || "https://raildata.njtransit.com/api/GTFSRT",
  login: "getToken",
};

/**
 * Buses and light rail. `GTFSG2` is the bus API's current version: its live trip ids match its own schedule (also
 * `getGTFS`, a public GET). The older `/api/GTFS/` feeds answer "Feed file not found", and the website's `bus_data.zip`
 * numbers trips differently, so no live bus matches it.
 */
export const NJT_BUS_API: NjtApi = {
  label: "NJ Transit bus data",
  base: process.env.NJT_BUS_BASE || "https://pcsdata.njtransit.com/api/GTFSG2",
  login: "authenticateUser",
};

/** After a failed sign-in, wait this long before the next, so an outage or a bad login does not use up the day's tokens. */
export const SIGN_IN_COOLDOWN_MS = 5 * 60_000;
const SIGN_IN_TIMEOUT_MS = 15_000;

interface Session {
  token?: string;
  /** A sign-in in flight, shared by every request that needs a token meanwhile. */
  pending?: Promise<string>;
  failedAt?: number;
  failure?: string;
}
const sessions = new Map<string, Session>();
const sessionOf = (api: NjtApi) => sessions.get(api.base) ?? sessions.set(api.base, {}).get(api.base)!;

/** For tests: forget every token. */
export const resetNjtSessions = () => sessions.clear();

function login(): { username: string; password: string } {
  const username = process.env.NJT_USERNAME;
  const password = process.env.NJT_PASSWORD;
  if (!username || !password) throw new Error("NJT_USERNAME and NJT_PASSWORD are not set (a free NJ Transit developer login)");
  return { username, password };
}

async function signIn(api: NjtApi, { username, password }: { username: string; password: string }): Promise<string> {
  const body = new FormData();
  body.set("username", username);
  body.set("password", password);
  // Not tied to the caller's request: a sign-in that NJ Transit has counted should not be thrown away because one viewer left.
  const res = await fetch(`${api.base}/${api.login}`, { method: "POST", body, cache: "no-store", signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${api.label} sign-in responded ${res.status}`);
  const reply = (await res.json().catch(() => undefined)) as { Authenticated?: unknown; UserToken?: unknown } | undefined;
  if (String(reply?.Authenticated).toLowerCase() !== "true" || typeof reply?.UserToken !== "string" || !reply.UserToken) {
    throw new Error(`${api.label} refused the sign-in (check NJT_USERNAME and NJT_PASSWORD)`);
  }
  return reply.UserToken;
}

/** The API's token: the one this server instance already has, or a new sign-in shared by everyone waiting for it. */
export function sessionToken(api: NjtApi, now = Date.now()): Promise<string> {
  const session = sessionOf(api);
  if (session.token) return Promise.resolve(session.token);
  if (session.pending) return session.pending;
  let credentials: ReturnType<typeof login>;
  try {
    credentials = login();
  } catch (err) {
    return Promise.reject(err);
  }
  if (session.failedAt !== undefined && now - session.failedAt < SIGN_IN_COOLDOWN_MS) {
    const minutes = Math.ceil((SIGN_IN_COOLDOWN_MS - (now - session.failedAt)) / 60_000);
    return Promise.reject(new Error(`${session.failure}; trying again in ${minutes} min`));
  }
  const pending: Promise<string> = signIn(api, credentials)
    .then(
      (token) => {
        session.token = token;
        session.failedAt = undefined;
        return token;
      },
      (err: unknown) => {
        session.failedAt = Date.now();
        session.failure = err instanceof Error ? err.message : `${api.label} sign-in failed`;
        throw err;
      },
    )
    .finally(() => {
      if (session.pending === pending) session.pending = undefined;
    });
  session.pending = pending;
  return pending;
}

/** Drop a token a feed refused, unless another request has already replaced it. */
function forget(api: NjtApi, token: string) {
  const session = sessionOf(api);
  if (session.token === token) session.token = undefined;
}

const post = (url: string, token: string, signal: AbortSignal) => {
  const body = new FormData();
  body.set("token", token);
  return fetch(url, { method: "POST", body, signal, cache: "no-store" });
};

/** NJ Transit answers a stale or unknown token with an error that says so (`{"errorMessage":"Invalid token."}`, HTTP 500). */
async function refusesToken(res: Response): Promise<boolean> {
  if (res.ok && !res.headers.get("content-type")?.includes("json")) return false;
  const text = await res.clone().text().catch(() => "");
  return /token/i.test(text);
}

/** Posts the session token for a feed; if the feed refuses it, signs in again once and retries. */
export function njtRequest(api: NjtApi): FeedRequest {
  return async (url, signal) => {
    const token = await sessionToken(api);
    const res = await post(url, token, signal);
    if (!(await refusesToken(res))) return res;
    forget(api, token);
    return post(url, await sessionToken(api), signal);
  };
}

/**
 * NJ Transit puts the track a train is assigned in each stop update's headsign ("Track:7", "Track:A"). Only real platform
 * tracks are kept: the feed also names the dispatcher's tracks ("Track:Single", "Track:Siding"), which mean nothing to riders.
 */
export function njtTrack(update: rt.TripUpdate.IStopTimeUpdate): string | undefined {
  const m = /^Track:\s*(\d{1,2}[A-Z]?|[A-Z])$/i.exec(update.stopTimeProperties?.stopHeadsign?.trim() ?? "");
  return m?.[1]!.toUpperCase();
}
