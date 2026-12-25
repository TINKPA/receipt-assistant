/**
 * The original of a mail that is kept outside this service.
 *
 * A mail that belongs to one of the owner's projects has its original
 * there; the file this service holds is then a cache that may be deleted
 * at any time. A small read-only service on the host hands the original
 * out by Message-ID, so the container mounts none of the owner's folders
 * and a mail is still found after its project was renamed or archived.
 *
 * `MAIL_ORIGINALS_URL` unset turns all of this off: every file is then
 * read from the uploads dir, as before.
 *
 * The answer is trusted only as far as its Message-ID: a body that
 * carries another one is refused.
 */
import { createHash } from "crypto";
import { mkdir, rename, writeFile } from "fs/promises";
import * as path from "path";
import { HttpProblem } from "./problem.js";
import { resolveInside, resolveStoredFile } from "./files.js";

const TIMEOUT_MS = 4_000;
const MAX_BYTES = 60 * 1024 * 1024;

export type MailOriginal =
  | { status: "found"; bytes: Buffer }
  /** Nobody else holds it: this service's own file is the original. */
  | { status: "absent" }
  /** The host service could not be asked, or its answer was refused. */
  | { status: "unavailable"; reason: string };

/** The Message-ID header of a raw message, unfolded, without `<>`. */
export function rawMessageId(bytes: Buffer): string | null {
  const text = bytes.subarray(0, 262_144).toString("latin1");
  const end = text.search(/\r?\n\r?\n/);
  const head = (end === -1 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  const m = /^message-id:[ \t]*(.*)$/im.exec(head);
  const id = m?.[1]?.replace(/\s+/g, "").replace(/^<|>$/g, "");
  return id ? id : null;
}

export async function fetchMailOriginal(
  messageId: string | null | undefined,
): Promise<MailOriginal> {
  const base = process.env.MAIL_ORIGINALS_URL?.trim();
  const id = messageId?.trim().replace(/^<|>$/g, "");
  if (!base || !id) return { status: "absent" };
  try {
    const r = await fetch(`${base.replace(/\/$/, "")}/mail/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${process.env.MAIL_ORIGINALS_TOKEN ?? ""}` },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 404) {
      await r.body?.cancel();
      return { status: "absent" };
    }
    if (!r.ok) {
      await r.body?.cancel();
      return { status: "unavailable", reason: `http ${r.status}` };
    }
    if (Number(r.headers.get("content-length") ?? 0) > MAX_BYTES) {
      await r.body?.cancel();
      return { status: "unavailable", reason: "too large" };
    }
    const bytes = Buffer.from(await r.arrayBuffer());
    if (rawMessageId(bytes) !== id.replace(/\s+/g, "")) {
      return { status: "unavailable", reason: "message-id mismatch" };
    }
    return { status: "found", bytes };
  } catch (err) {
    return { status: "unavailable", reason: (err as Error).name };
  }
}

export class MailOriginalUnavailableProblem extends HttpProblem {
  constructor(documentId: string, reason: string) {
    super(
      503,
      "mail-original-unavailable",
      "The original of this email could not be read",
      `Document ${documentId} has no cached file, and the service that holds the original did not answer (${reason}). Try again later.`,
      { document_id: documentId },
    );
    this.headers = { "Retry-After": "30" };
  }
}

/**
 * The bytes to show for an email: the original where one is kept outside,
 * else this service's own file (`null`). An original that cannot be asked
 * for falls back to the file; with no file either, that is a 503 and not
 * a 404, because the mail does exist.
 */
export async function readMailOriginal(
  uploadDir: string,
  doc: { id: string; message_id: string | null; file_path: string | null },
): Promise<{ bytes: Buffer; etag: string } | null> {
  const got = await fetchMailOriginal(doc.message_id);
  if (got.status === "found") {
    return {
      bytes: got.bytes,
      etag: `"${createHash("sha256").update(got.bytes).digest("hex")}"`,
    };
  }
  if (got.status === "unavailable") {
    console.warn(`[mail-original] document ${doc.id}: ${got.reason}; using the stored file`);
    if (!(await resolveStoredFile(uploadDir, doc.file_path))) {
      throw new MailOriginalUnavailableProblem(doc.id, got.reason);
    }
  }
  return null;
}

/**
 * Put a deleted cache file back, for the paths that hand a file to the
 * extraction agent. Does nothing when the file is there. True when the
 * file exists afterwards.
 */
export async function ensureMailCache(
  uploadDir: string,
  doc: { id: string; message_id: string | null; file_path: string | null },
): Promise<boolean> {
  if (await resolveStoredFile(uploadDir, doc.file_path)) return true;
  if (!doc.file_path || !doc.message_id) return false;
  const abs = resolveInside(uploadDir, doc.file_path);
  if (!abs) return false;
  const got = await fetchMailOriginal(doc.message_id);
  if (got.status === "unavailable") throw new MailOriginalUnavailableProblem(doc.id, got.reason);
  if (got.status === "absent") return false;
  await mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  await writeFile(tmp, got.bytes);
  await rename(tmp, abs);
  console.log(`[mail-original] document ${doc.id}: cache rebuilt from the original`);
  return true;
}
