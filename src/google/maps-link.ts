/**
 * A Google Maps link to the one place it names (`maps_url` on
 * `POST /v1/wish-items`).
 *
 * A place's link carries Google's feature id, two 64-bit halves
 * (`!1s0x80c2d00b0ec3d19d:0x4b6d2fa4e7dd0845`, or `ftid=`); the second half
 * alone is the `cid`. A `ChIJ…` place id is the same two numbers in a small
 * protobuf, so it is computed here, not searched for: the link's own place
 * is the answer, never a namesake. Place Details also accepts the id with a
 * zero first half and answers with the full one, which is how a `cid` link
 * works; `canonicalPlace` always asks, so what is stored is Google's own
 * current id.
 *
 * The app's share button gives a short link (`maps.app.goo.gl/…`), which
 * says nothing until followed. The link is the caller's, so only the hosts
 * below are ever requested, one redirect at a time, over https, and no
 * response body is read.
 */
import { GooglePlacesApiKeyMissing, GooglePlacesError } from "./places-fetch.js";

const MAX_HOPS = 5;
const MAX_U64 = (1n << 64n) - 1n;
const PLACE_ID = /^[A-Za-z0-9_-]{10,300}$/;

export type MapsLinkProblem = "not_maps" | "no_place" | "dead_link" | "unreachable";

export class MapsLinkError extends Error {
  constructor(public readonly problem: MapsLinkProblem) {
    super(`maps link: ${problem}`);
    this.name = "MapsLinkError";
  }
}

/** The `ChIJ…` place id of a feature id's two halves. */
export function placeIdFromFeature(high: bigint, low: bigint): string {
  const b = Buffer.alloc(20);
  b.set([0x0a, 0x12, 0x09], 0);
  b.writeBigUInt64LE(high, 3);
  b[11] = 0x11;
  b.writeBigUInt64LE(low, 12);
  return b.toString("base64url");
}

function isShortLink(u: URL): boolean {
  return u.hostname === "maps.app.goo.gl" || (u.hostname === "goo.gl" && u.pathname.startsWith("/maps/"));
}

function isMapsPage(u: URL): boolean {
  const m = /^(www\.|maps\.)?google\.(com|[a-z]{2}|com?\.[a-z]{2})$/.exec(u.hostname);
  return m !== null && (m[1] === "maps." || /^\/maps(\/|$)/.test(u.pathname));
}

/** The place id a full (not short) Maps link names, or null. */
export function placeIdInLink(u: URL): string | null {
  // Directions name several places; none of them is "the" place.
  if (/^\/maps\/dir(\/|$)/.test(u.pathname)) return null;
  const given = u.searchParams.get("query_place_id") ?? /^place_id:(.+)$/.exec(u.searchParams.get("q") ?? "")?.[1];
  if (given && PLACE_ID.test(given)) return given;

  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* a stray % in a name; the ids have none */
  }
  // A place opened from a search or another place can carry both; the one
  // shown is the last.
  const feature =
    [...path.matchAll(/!1s0x([0-9a-f]{1,16}):0x([0-9a-f]{1,16})/gi)].at(-1) ??
    /^0x([0-9a-f]{1,16}):0x([0-9a-f]{1,16})$/i.exec(u.searchParams.get("ftid") ?? "");
  if (feature) {
    const low = BigInt(`0x${feature[2]}`);
    if (low > 0n) return placeIdFromFeature(BigInt(`0x${feature[1]}`), low);
  }
  const cid = u.searchParams.get("cid") ?? "";
  if (/^\d{1,20}$/.test(cid)) {
    const low = BigInt(cid);
    if (low > 0n && low <= MAX_U64) return placeIdFromFeature(0n, low);
  }
  return null;
}

/** The place id a Maps link names, following a short link to its page. */
export async function placeIdFromMapsLink(link: string, opts: { timeoutMs?: number } = {}): Promise<string> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 8000);
  let u = new URL(link);
  for (let hop = 0; ; hop++) {
    if (u.port !== "" || u.username !== "" || u.password !== "") throw new MapsLinkError("not_maps");
    if (isMapsPage(u)) {
      const id = placeIdInLink(u);
      if (!id) throw new MapsLinkError("no_place");
      return id;
    }
    // A short link may lead off Maps (a list, a website): not a place.
    if (!isShortLink(u)) throw new MapsLinkError(hop === 0 ? "not_maps" : "no_place");
    if (hop >= MAX_HOPS) throw new MapsLinkError("dead_link");
    u.protocol = "https:";
    let resp: globalThis.Response;
    try {
      resp = await fetch(u, { redirect: "manual", signal });
      await resp.body?.cancel();
    } catch {
      throw new MapsLinkError("unreachable");
    }
    if (resp.status >= 500 || resp.status === 429) throw new MapsLinkError("unreachable");
    const to = resp.headers.get("location");
    if (resp.status < 300 || resp.status >= 400 || !to || !URL.canParse(to, u)) throw new MapsLinkError("dead_link");
    u = new URL(to, u);
  }
}

/** Google's current id and name for a place id, computed or copied. */
export async function canonicalPlace(
  placeId: string,
  opts: { apiKey?: string; timeoutMs?: number } = {},
): Promise<{ google_place_id: string; name: string | null }> {
  const apiKey = opts.apiKey ?? process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new GooglePlacesApiKeyMissing();
  const resp = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=en`, {
    headers: { "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": "id,displayName" },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
  });
  if (!resp.ok) throw new GooglePlacesError(resp.status, placeId, "en", await resp.text().catch(() => ""));
  const body = (await resp.json()) as { id?: string; displayName?: { text?: string } };
  return { google_place_id: body.id || placeId, name: body.displayName?.text?.trim() || null };
}
