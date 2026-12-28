/**
 * The original of a document that is kept outside this service.
 *
 * A document that belongs to one of the owner's projects or areas has its
 * original there; the file this service holds is then a cache that may be
 * deleted at any time. A small read-only service on the host hands the
 * original out by its key: the Message-ID for an email, the SHA-256
 * (`documents.sha256`) for a scan, photo, PDF or saved page. The container
 * therefore mounts none of the owner's folders, and an original is still
 * found after its project was renamed or archived.
 *
 * An email is always asked for. Any other file is asked for only when a
 * linked transaction names it in `metadata.file_originals`
 * (`[{sha256, path}]`; the path is for people, never used to look it up)
 * or when this service's own file is gone, so an ordinary receipt costs
 * no lookup.
 *
 * `MAIL_ORIGINALS_URL` unset turns all of this off: every file is then
 * read from the uploads dir, as before.
 *
 * The answer is trusted only as far as its key: a body with another
 * Message-ID or another hash is refused.
 */
import { createHash } from "crypto";
import { mkdir, rename, writeFile } from "fs/promises";
import * as path from "path";
import { HttpProblem } from "./problem.js";
import { resolveInside, resolveStoredFile } from "./files.js";

const TIMEOUT_MS = 4_000;
const MAX_BYTES = 60 * 1024 * 1024;

export type Original =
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

export type OriginalKey =
  | { by: "mail"; messageId: string }
  | { by: "file"; sha256: string };

/** What this module needs to know of a document. */
export interface OriginalDoc {
  id: string;
  kind: string;
  message_id: string | null;
  sha256: string;
  file_path: string | null;
}

export function originalKey(doc: OriginalDoc): OriginalKey {
  const messageId = doc.kind === "receipt_email" ? doc.message_id?.trim().replace(/^<|>$/g, "") : "";
  return messageId ? { by: "mail", messageId } : { by: "file", sha256: doc.sha256 };
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function matches(key: OriginalKey, bytes: Buffer): boolean {
  return key.by === "mail"
    ? rawMessageId(bytes) === key.messageId.replace(/\s+/g, "")
    : sha256(bytes) === key.sha256;
}

export async function fetchOriginal(key: OriginalKey): Promise<Original> {
  const base = process.env.MAIL_ORIGINALS_URL?.trim();
  if (!base) return { status: "absent" };
  const at = key.by === "mail" ? `mail/${encodeURIComponent(key.messageId)}` : `file/${encodeURIComponent(key.sha256)}`;
  try {
    const r = await fetch(`${base.replace(/\/$/, "")}/${at}`, {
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
    if (!matches(key, bytes)) return { status: "unavailable", reason: "key mismatch" };
    return { status: "found", bytes };
  } catch (err) {
    return { status: "unavailable", reason: (err as Error).name };
  }
}

export class OriginalUnavailableProblem extends HttpProblem {
  constructor(documentId: string, by: OriginalKey["by"], reason: string) {
    super(
      503,
      by === "mail" ? "mail-original-unavailable" : "file-original-unavailable",
      `The original of this ${by === "mail" ? "email" : "document"} could not be read`,
      `Document ${documentId} has no cached file, and the service that holds the original did not answer (${reason}). Try again later.`,
      { document_id: documentId },
    );
    this.headers = { "Retry-After": "30" };
  }
}

/**
 * The bytes to show: the original where one is kept outside, else this
 * service's own file (`null`). An original that cannot be asked for falls
 * back to the file; with no file either, that is a 503 and not a 404,
 * because the document may well exist.
 *
 * `namedOutside` says whether a linked transaction names this file in
 * `metadata.file_originals`; it is not called for an email.
 */
export async function readOriginal(
  uploadDir: string,
  doc: OriginalDoc,
  namedOutside: () => Promise<boolean>,
): Promise<{ bytes: Buffer; etag: string } | null> {
  const key = originalKey(doc);
  const stored = (await resolveStoredFile(uploadDir, doc.file_path)) !== null;
  if (key.by === "file" && stored && !(await namedOutside())) return null;
  const got = await fetchOriginal(key);
  if (got.status === "found") return { bytes: got.bytes, etag: `"${sha256(got.bytes)}"` };
  if (got.status === "unavailable") {
    console.warn(`[original] document ${doc.id}: ${got.reason}; using the stored file`);
    if (!stored) throw new OriginalUnavailableProblem(doc.id, key.by, got.reason);
  }
  return null;
}

/**
 * Put a deleted cache file back, for the paths that hand a file to the
 * extraction agent. Does nothing when the file is there. True when the
 * file exists afterwards.
 */
export async function ensureCache(uploadDir: string, doc: OriginalDoc): Promise<boolean> {
  if (await resolveStoredFile(uploadDir, doc.file_path)) return true;
  if (!doc.file_path) return false;
  const abs = resolveInside(uploadDir, doc.file_path);
  if (!abs) return false;
  const key = originalKey(doc);
  const got = await fetchOriginal(key);
  if (got.status === "unavailable") throw new OriginalUnavailableProblem(doc.id, key.by, got.reason);
  if (got.status === "absent") return false;
  await mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  await writeFile(tmp, got.bytes);
  await rename(tmp, abs);
  console.log(`[original] document ${doc.id}: cache rebuilt from the original`);
  return true;
}
