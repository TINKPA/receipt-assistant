/**
 * Checks `src/google/maps-link.ts` on fixed links. No network, no database:
 *   npx tsx scripts/check-maps-link.ts
 */
import { MapsLinkError, placeIdFromMapsLink } from "../src/google/maps-link.js";

const FULL = "ChIJndHDDgvQwoARRQjd56QvbUs";
const CID_ONLY = "ChIJAAAAAAAAAAARRQjd56QvbUs";
const FT = "0x80c2d00b0ec3d19d:0x4b6d2fa4e7dd0845";
const cases: [string, string, string][] = [
  ["desktop link", `https://www.google.com/maps/place/Che+Hien+Khanh/@34.06,-118.09,475m/data=!3m1!1e3!4m10!1m2!2m1!1sChe+Hien+Khanh!3m6!1s${FT}!8m2!3d34.06!4d-118.09?entry=ttu`, FULL],
  ["encoded data", `https://www.google.com/maps/place/X/data=!4m2!3m1!1s${FT.replace(":", "%3A")}`, FULL],
  ["last place wins", `https://www.google.com/maps/place/X/data=!1s0x1:0x2!3m6!1s${FT}`, FULL],
  ["ftid", `https://maps.google.com/?q=X&ftid=${FT}`, FULL],
  ["cid", "https://maps.google.com/?cid=5435052710617221189", CID_ONLY],
  ["zero first half", "https://www.google.co.jp/maps/place/X/data=!1s0x0:0x4b6d2fa4e7dd0845", CID_ONLY],
  ["place_id", `https://www.google.com/maps/place/?q=place_id:${FULL}`, FULL],
  ["query_place_id", `https://www.google.com/maps/search/?api=1&query=x&query_place_id=${FULL}`, FULL],
  ["stray percent", `https://www.google.com/maps/place/100%/data=!1s${FT}`, FULL],
  ["search only", "https://www.google.com/maps/search/pho/@34,-118,15z", "no_place"],
  ["directions", `https://www.google.com/maps/dir/A/B/data=!1s${FT}`, "no_place"],
  ["cid too big", "https://maps.google.com/?cid=99999999999999999999", "no_place"],
  ["google, not maps", `https://www.google.com/search?q=x&ftid=${FT}`, "not_maps"],
  ["another site", "https://www.yelp.com/biz/x", "not_maps"],
  ["lookalike host", `https://www.google.com.evil.io/maps/place/X/data=!1s${FT}`, "not_maps"],
  ["lookalike short host", "https://maps.app.goo.gl.evil.io/x", "not_maps"],
  ["port", `https://www.google.com:8443/maps?ftid=${FT}`, "not_maps"],
  ["credentials", `https://a:b@www.google.com/maps?ftid=${FT}`, "not_maps"],
  ["local address", "http://127.0.0.1:3000/maps", "not_maps"],
];
// Redirects, answered by a stub that refuses any host it does not know.
const hops: Record<string, string | null> = {
  "https://maps.app.goo.gl/ok": `https://www.google.com/maps/place/X/data=!1s${FT}`,
  "https://maps.app.goo.gl/twice": "https://goo.gl/maps/ok2",
  "https://goo.gl/maps/ok2": `https://maps.google.com/?ftid=${FT}`,
  "https://maps.app.goo.gl/inside": "http://169.254.169.254/latest",
  "https://maps.app.goo.gl/loop": "https://maps.app.goo.gl/loop",
  "https://maps.app.goo.gl/gone": null,
};
const asked: string[] = [];
globalThis.fetch = (async (u: URL) => {
  asked.push(String(u));
  if (!(String(u) in hops)) throw new Error(`unexpected request ${u}`);
  const to = hops[String(u)];
  return new Response(null, to ? { status: 302, headers: { location: to } } : { status: 404 });
}) as unknown as typeof fetch;
cases.push(
  ["short link", "https://maps.app.goo.gl/ok", FULL],
  ["short link over http", "http://maps.app.goo.gl/ok", FULL],
  ["two redirects", "https://maps.app.goo.gl/twice", FULL],
  ["redirect to an internal address", "https://maps.app.goo.gl/inside", "no_place"],
  ["redirect loop", "https://maps.app.goo.gl/loop", "dead_link"],
  ["dead short link", "https://maps.app.goo.gl/gone", "dead_link"],
);

let bad = 0;
for (const [name, link, want] of cases) {
  const got = await placeIdFromMapsLink(link).catch((e) => (e instanceof MapsLinkError ? e.problem : String(e)));
  if (got !== want) bad++;
  console.log(`${got === want ? "ok  " : "FAIL"} ${name}${got === want ? "" : `: got ${got}, want ${want}`}`);
}
if (asked.some((u) => !/^https:\/\/(maps\.app\.goo\.gl|goo\.gl)\//.test(u))) {
  bad++;
  console.log("FAIL a host outside the short-link hosts was requested");
}
console.log(bad ? `${bad} failed` : `all ${cases.length} passed`);
process.exit(bad ? 1 : 0);
