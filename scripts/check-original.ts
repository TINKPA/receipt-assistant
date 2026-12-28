/**
 * check-original.ts — src/http/original.ts against a fake host
 * service. No database, no network beyond loopback, synthetic mail and files only.
 *
 * Usage: npx tsx scripts/check-original.ts
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import {
  ensureCache,
  fetchOriginal,
  OriginalUnavailableProblem,
  rawMessageId,
  readOriginal,
} from "../src/http/original.js";

let failures = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}`);
  if (!ok) failures++;
}
const mail = (id: string) => Buffer.from(`From: a@example.com\r\nMessage-ID:\r\n <${id}>\r\nSubject: x\r\n\r\nMessage-ID: <body@example.com>\r\n`);

let mode: "ok" | "wrong" | "500" = "ok";
const scan = Buffer.from("%PDF-1.4 synthetic scan");
const sha = createHash("sha256").update(scan).digest("hex");
const nobody = "0".repeat(64);
let asked = 0;
const server = createServer((req, res) => {
  if (req.headers.authorization !== "Bearer t0ken") return void res.writeHead(401).end();
  asked++;
  if (mode === "500") return void res.writeHead(500).end();
  if (req.url === `/file/${sha}`) return void res.writeHead(200).end(mode === "wrong" ? "other bytes" : scan);
  const id = decodeURIComponent((req.url ?? "").replace("/mail/", ""));
  if (id !== "kept/1+a@example.com") return void res.writeHead(404).end();
  res.writeHead(200).end(mail(mode === "wrong" ? "other@example.com" : id));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const dir = await mkdtemp(path.join(tmpdir(), "mail-original-"));
const doc = (message_id: string | null, file_path: string | null) => ({ id: "d", kind: "receipt_email", message_id, sha256: nobody, file_path });
const file = (sha256: string, file_path: string | null) => ({ id: "f", kind: "receipt_pdf", message_id: null, sha256, file_path });
const readMail = (dir: string, d: ReturnType<typeof doc>) =>
  readOriginal(dir, d, async () => { throw new Error("an email is never looked up in metadata"); });
const named = async () => true;
const unnamed = async () => false;
const byMail = (messageId: string) => ({ by: "mail", messageId }) as const;
const id = "kept/1+a@example.com";
const throws503 = async (p: Promise<unknown>) =>
  p.then(() => false, (e) => e instanceof OriginalUnavailableProblem && e.status === 503);

check("folded header is read, the body's is not", rawMessageId(mail("z@example.com")) === "z@example.com");
check("no header is null", rawMessageId(Buffer.from("Subject: x\r\n\r\nMessage-ID: <b>")) === null);

check("off when no URL is set", (await fetchOriginal(byMail(id))).status === "absent");
process.env.MAIL_ORIGINALS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.MAIL_ORIGINALS_TOKEN = "t0ken";

check("found, id escaped", (await fetchOriginal(byMail(id))).status === "found");
check("not held elsewhere is absent", (await fetchOriginal(byMail("nobody@example.com"))).status === "absent");
await writeFile(path.join(dir, "cache.eml"), "cached");
check("<> around a stored Message-ID is accepted", (await readMail(dir, doc(`<${id}>`, null)))?.bytes.equals(mail(id)) === true);
check("original wins over the cache", (await readMail(dir, doc(id, "cache.eml")))?.bytes.equals(mail(id)) === true);
check("original shown with no cache", (await readMail(dir, doc(id, "gone.eml")))?.bytes.equals(mail(id)) === true);
check("absent leaves it to the file", (await readMail(dir, doc("nobody@example.com", "cache.eml"))) === null);

check("an existing cache is left alone", (await ensureCache(dir, doc(id, "cache.eml"))) && (await readFile(path.join(dir, "cache.eml"), "utf8")) === "cached");
check("a deleted cache is rebuilt", (await ensureCache(dir, doc(id, "gone.eml"))) && (await readFile(path.join(dir, "gone.eml"))).equals(mail(id)));
check("absent cannot be rebuilt", !(await ensureCache(dir, doc("nobody@example.com", "gone2.eml"))));
check("never written outside the uploads dir", !(await ensureCache(dir, doc(id, "../escape.eml"))));

await writeFile(path.join(dir, "cache.pdf"), "cached");
asked = 0;
check("file: not named, cache there: the file, nobody asked", (await readOriginal(dir, file(sha, "cache.pdf"), unnamed)) === null && asked === 0);
const got = await readOriginal(dir, file(sha, "cache.pdf"), named);
check("file: named: the original, its hash as ETag", got?.bytes.equals(scan) === true && got.etag === `"${sha}"`);
check("file: cache gone: the original even if not named", (await readOriginal(dir, file(sha, "gone.pdf"), unnamed))?.bytes.equals(scan) === true);
check("file: named but held by nobody: the file", (await readOriginal(dir, file(nobody, "cache.pdf"), named)) === null);
check("file: a deleted cache is rebuilt", (await ensureCache(dir, file(sha, "gone.pdf"))) && (await readFile(path.join(dir, "gone.pdf"))).equals(scan));
check("file: absent cannot be rebuilt", !(await ensureCache(dir, file(nobody, "gone2.pdf"))));

for (const m of ["wrong", "500"] as const) {
  mode = m;
  check(`${m}: falls back to the file`, (await readMail(dir, doc(id, "cache.eml"))) === null);
  check(`${m}: 503 with no file`, await throws503(readMail(dir, doc(id, "none.eml"))));
  check(`${m}: no cache is written`, await throws503(ensureCache(dir, doc(id, "none.eml"))));
  check(`${m}: file: falls back to the file`, (await readOriginal(dir, file(sha, "cache.pdf"), named)) === null);
  check(`${m}: file: 503 with no file`, await throws503(readOriginal(dir, file(sha, "none.pdf"), named)));
  check(`${m}: file: no cache is written`, await throws503(ensureCache(dir, file(sha, "none.pdf"))));
}
mode = "ok";
process.env.MAIL_ORIGINALS_TOKEN = "bad";
check("bad token is unavailable, not absent", (await fetchOriginal(byMail(id))).status === "unavailable");
server.close();
server.closeAllConnections();
process.env.MAIL_ORIGINALS_TOKEN = "t0ken";
check("service down: 503 with no file", await throws503(readMail(dir, doc(id, "none.eml"))));

console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
