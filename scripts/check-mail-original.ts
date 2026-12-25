/**
 * check-mail-original.ts — src/http/mail-original.ts against a fake host
 * service. No database, no network beyond loopback, synthetic mail only.
 *
 * Usage: npx tsx scripts/check-mail-original.ts
 */
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import {
  ensureMailCache,
  fetchMailOriginal,
  MailOriginalUnavailableProblem,
  rawMessageId,
  readMailOriginal,
} from "../src/http/mail-original.js";

let failures = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}`);
  if (!ok) failures++;
}
const mail = (id: string) => Buffer.from(`From: a@example.com\r\nMessage-ID:\r\n <${id}>\r\nSubject: x\r\n\r\nMessage-ID: <body@example.com>\r\n`);

let mode: "ok" | "wrong" | "500" = "ok";
const server = createServer((req, res) => {
  if (req.headers.authorization !== "Bearer t0ken") return void res.writeHead(401).end();
  if (mode === "500") return void res.writeHead(500).end();
  const id = decodeURIComponent((req.url ?? "").replace("/mail/", ""));
  if (id !== "kept/1+a@example.com") return void res.writeHead(404).end();
  res.writeHead(200).end(mail(mode === "wrong" ? "other@example.com" : id));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const dir = await mkdtemp(path.join(tmpdir(), "mail-original-"));
const doc = (message_id: string | null, file_path: string | null) => ({ id: "d", message_id, file_path });
const id = "kept/1+a@example.com";
const throws503 = async (p: Promise<unknown>) =>
  p.then(() => false, (e) => e instanceof MailOriginalUnavailableProblem && e.status === 503);

check("folded header is read, the body's is not", rawMessageId(mail("z@example.com")) === "z@example.com");
check("no header is null", rawMessageId(Buffer.from("Subject: x\r\n\r\nMessage-ID: <b>")) === null);

check("off when no URL is set", (await fetchMailOriginal(id)).status === "absent");
process.env.MAIL_ORIGINALS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.MAIL_ORIGINALS_TOKEN = "t0ken";

check("found, id escaped, <> accepted", (await fetchMailOriginal(`<${id}>`)).status === "found");
check("not held elsewhere is absent", (await fetchMailOriginal("nobody@example.com")).status === "absent");
await writeFile(path.join(dir, "cache.eml"), "cached");
check("original wins over the cache", (await readMailOriginal(dir, doc(id, "cache.eml")))?.bytes.equals(mail(id)) === true);
check("original shown with no cache", (await readMailOriginal(dir, doc(id, "gone.eml")))?.bytes.equals(mail(id)) === true);
check("absent leaves it to the file", (await readMailOriginal(dir, doc("nobody@example.com", "cache.eml"))) === null);

check("an existing cache is left alone", (await ensureMailCache(dir, doc(id, "cache.eml"))) && (await readFile(path.join(dir, "cache.eml"), "utf8")) === "cached");
check("a deleted cache is rebuilt", (await ensureMailCache(dir, doc(id, "gone.eml"))) && (await readFile(path.join(dir, "gone.eml"))).equals(mail(id)));
check("absent cannot be rebuilt", !(await ensureMailCache(dir, doc("nobody@example.com", "gone2.eml"))));
check("never written outside the uploads dir", !(await ensureMailCache(dir, doc(id, "../escape.eml"))));

for (const m of ["wrong", "500"] as const) {
  mode = m;
  check(`${m}: falls back to the file`, (await readMailOriginal(dir, doc(id, "cache.eml"))) === null);
  check(`${m}: 503 with no file`, await throws503(readMailOriginal(dir, doc(id, "none.eml"))));
  check(`${m}: no cache is written`, await throws503(ensureMailCache(dir, doc(id, "none.eml"))));
}
mode = "ok";
process.env.MAIL_ORIGINALS_TOKEN = "bad";
check("bad token is unavailable, not absent", (await fetchMailOriginal(id)).status === "unavailable");
server.close();
server.closeAllConnections();
process.env.MAIL_ORIGINALS_TOKEN = "t0ken";
check("service down: 503 with no file", await throws503(readMailOriginal(dir, doc(id, "none.eml"))));

console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
