/**
 * `/v1/documents` — multipart upload + content serve + link management.
 *
 * Endpoints:
 *   POST   /v1/documents                 — multipart upload (sha256 dedup)
 *   GET    /v1/documents/:id             — metadata + ETag/If-None-Match
 *   GET    /v1/documents/:id/content     — binary stream
 *   POST   /v1/documents/:id/links       — link to a transaction
 *   DELETE /v1/documents/:id/links/:txn  — unlink
 *   DELETE /v1/documents/:id             — soft delete (default), or
 *                                          ?hard=true (row + file moved
 *                                          to .trash/) / ?cascade=true
 *                                          (also handle linked txns;
 *                                          combine with ?hard=true for
 *                                          full purge — file still goes
 *                                          to .trash/, never unlinked)
 *   POST   /v1/documents/:id/restore     — clear deleted_at
 *
 * Idempotency here is intentionally *not* driven by the
 * `Idempotency-Key` header — sha256 of the file bytes is the natural
 * idempotency token. Re-uploading identical bytes returns the existing
 * row with 200 OK, not 201. Re-uploading bytes whose row is currently
 * soft-deleted resurrects the row (clears deleted_at).
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { settleWishesSafely } from "../wish/loop.js";
import * as path from "path";
import { z } from "zod";
import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import {
  Document,
  DocumentKind,
  CreateDocumentLinkRequest,
  UploadDocumentForm,
  ReExtractDocumentResponse,
  CascadeDeleteReport,
} from "../schemas/v1/document.js";
import { ProblemDetails, Uuid } from "../schemas/v1/common.js";
import { NotFoundProblem, ValidationProblem } from "../http/problem.js";
import {
  setEtag,
  representationEtag,
  sendWithRepresentationEtag,
} from "../http/etag.js";
import { resolveStoredFile, sendStoredFile } from "../http/files.js";
import { parseOrThrow } from "../http/validate.js";
import {
  getDocumentById,
  uploadDocumentBytes,
  linkDocumentToTransaction,
  unlinkDocumentFromTransaction,
  softDeleteDocument,
  hardDeleteDocument,
  restoreDocument,
  cascadeDeleteDocument,
  reExtractDocument,
  renderDocumentHtml,
  extForMime,
  getUploadDir,
  readDocumentOriginal,
  type DocumentKindValue,
} from "./documents.service.js";

export const documentsRouter: Router = Router();

// Multer with memory storage so we can sha256 the bytes *before*
// committing them to disk — critical for the dedup contract.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
});

/**
 * Documents carry no `version` column, and three different things are
 * served under `/v1/documents/:id*`, each with the tag that fits it:
 *
 *   - the metadata JSON changes — soft delete and restore move
 *     `deleted_at`, re-extract rewrites `ocr_text` — so its ETag is a
 *     digest of the body (`representationEtag`). It used to be the
 *     constant `W/"1"`, which answered every revalidation with a 304 and
 *     left a client holding the pre-delete, pre-re-extract row for good;
 *   - `/content` is the stored bytes, which never change for a given
 *     document: its ETag is their sha256;
 *   - `/rendered` is `RENDER_VERSION`, below.
 */

/**
 * ETag for `/rendered`.
 *
 * What that route returns is a FUNCTION of the document's bytes and the
 * sanitizer profile plus CSP that present them. The bytes are fixed; the
 * function changes when we change it.
 *
 * The route answers If-None-Match with a 304, so a tag that never moves
 * means every browser that has already opened a fold keeps its stale
 * copy forever — #243 shipped the fix and no existing reader would have
 * seen it. Bump this whenever `renderDocumentHtml` or this response's
 * CSP changes.
 *
 *   1 — original render
 *   2 — #243: <style> allowed through, style-src narrowed to
 *       'unsafe-inline'
 */
const RENDER_VERSION = 2;

// ── Helpers ────────────────────────────────────────────────────────────

function asyncHandler<T>(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<T>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}

const IdOnlyParams = z.object({ id: Uuid });

/** Query for `POST /:id/re-extract` — names which linked transaction to
 *  re-derive when the document links to more than one (#167). */
const ReExtractQuery = z.object({ transaction_id: Uuid.optional() });
const LinkParams = z.object({ id: Uuid, txn_id: Uuid });

// ── POST /v1/documents ─────────────────────────────────────────────────

documentsRouter.post(
  "/",
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const file = req.file;
    if (!file) {
      // Explicit 422 to match the rest of the surface — missing field
      // is a validation issue, not a generic 400.
      throw new ValidationProblem([
        { path: "file", code: "required", message: "multipart field `file` is required" },
      ]);
    }

    const rawKind = (req.body?.kind as string | undefined) ?? "other";
    const kind = parseOrThrow(DocumentKind, rawKind) as DocumentKindValue;

    const { doc, created } = await uploadDocumentBytes({
      workspaceId: req.ctx.workspaceId,
      bytes: file.buffer,
      mimeType: file.mimetype ?? null,
      kind,
    });

    res.setHeader("ETag", representationEtag(doc));
    if (created) {
      res.setHeader("Location", `/v1/documents/${doc.id}`);
      res.status(201).json(doc);
    } else {
      // Dedup hit — same bytes, same row, 200 OK.
      res.status(200).json(doc);
    }
  }),
);

// ── GET /v1/documents/:id ──────────────────────────────────────────────

/** The four string spellings every boolean-ish query flag on this router
 *  accepts. Shared so `include_deleted`, `hard`, and `cascade` can never
 *  drift apart. */
const BoolFlag = z.union([
  z.literal("true"),
  z.literal("1"),
  z.literal("false"),
  z.literal("0"),
]);

const IncludeDeletedQuery = z.object({
  include_deleted: BoolFlag.optional(),
});

function parseIncludeDeleted(q: unknown): boolean {
  const parsed = IncludeDeletedQuery.safeParse(q);
  if (!parsed.success) return false;
  return flagTrue(parsed.data.include_deleted);
}

documentsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    const includeDeleted = parseIncludeDeleted(req.query);
    const doc = await getDocumentById(req.ctx.workspaceId, id, { includeDeleted });
    if (!doc) throw new NotFoundProblem("Document", id);

    sendWithRepresentationEtag(req, res, doc);
  }),
);

// ── GET /v1/documents/:id/content ──────────────────────────────────────

documentsRouter.get(
  "/:id/content",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    const doc = await getDocumentById(req.ctx.workspaceId, id);
    if (!doc) throw new NotFoundProblem("Document", id);

    // A document whose original is kept in one of the owner's projects is
    // read from there; the stored file is only a cache of it.
    const original = await readDocumentOriginal(req.ctx.workspaceId, doc);
    if (original && doc.kind === "receipt_email") {
      res.setHeader("X-Document-Source", "original");
      res.setHeader("Content-Type", "message/rfc822");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", `inline; filename="${doc.id}.eml"`);
      res.setHeader("ETag", original.etag);
      res.end(original.bytes);
      return;
    }
    if (!original && !doc.file_path) throw new NotFoundProblem("Document content", id);

    // Only a regular file under the uploads dir is ever streamed, even
    // if the row's `file_path` says otherwise (see http/files.ts).
    const absPath = original ? null : await resolveStoredFile(getUploadDir(), doc.file_path);
    if (!original && !absPath) throw new NotFoundProblem("Document content", id);

    res.setHeader("X-Document-Source", original ? "original" : "stored");
    const storedExt = path.extname(doc.file_path ?? "").toLowerCase();
    const ext = extForMime(doc.mime_type) ?? storedExt.replace(/^\./, "");
    const filename = ext ? `${doc.id}.${ext}` : doc.id;

    // /content streams the raw stored bytes. HTML/XML/SVG can execute
    // script if a browser renders them inline same-origin (the detail
    // viewer's PDF <iframe>, or a direct navigation), and this endpoint
    // has no sanitize pass. Such docs are never legitimately viewed here
    // — HTML receipts go through /rendered (sanitized + CSP + sandboxed)
    // — so serve any active-content doc as an opaque, non-executable
    // download instead of inline. Detected by mime OR extension so a
    // near-miss mime (e.g. a .html uploaded as application/xhtml+xml)
    // can't slip through. Images and PDFs are unchanged (rendered inline
    // by <img> / the PDF viewer). #137 security review.
    const baseMime = (doc.mime_type ?? "").split(";")[0]!.trim().toLowerCase();
    const isActiveContent =
      ["text/html", "application/xhtml+xml", "image/svg+xml", "application/xml", "text/xml"].includes(baseMime) ||
      [".html", ".htm", ".xhtml", ".svg", ".xml"].includes(storedExt);
    if (isActiveContent) {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    } else {
      res.setHeader("Content-Type", doc.mime_type ?? "application/octet-stream");
      res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
    }
    res.setHeader("ETag", `"${doc.sha256}"`);
    if (original) {
      res.end(original.bytes);
      return;
    }
    await sendStoredFile(res, absPath!);
  }),
);

// ── GET /v1/documents/:id/rendered ─────────────────────────────────────
//
// Serve a sanitized HTML rendering for the detail page's "Original
// receipt / email" fold. Two sources: a receipt_email `.eml` (decoded,
// #122) or a raw text/html document (sanitized as-is, #137).
// Safety: a strict CSP (no script-src) + the frontend's sandboxed iframe
// neutralize any active content; the service-side sanitize is the third
// layer. Remote images are allowed (product decision — fidelity).
documentsRouter.get(
  "/:id/rendered",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    const html = await renderDocumentHtml(req.ctx.workspaceId, id);
    // Treat an empty render (e.g. a 0-byte HTML file) as missing rather
    // than serving a blank 200 that shows as an empty iframe. #137.
    if (html == null || html.trim() === "") {
      throw new NotFoundProblem("Document content", id);
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      // `style-src` is deliberately 'unsafe-inline' and NOTHING else.
      // Inline is required — the sanitizer now passes the document's own
      // <style> blocks and `style=` attributes through (#243) — but no
      // remote origin is: `<link>` is not an allowed tag, so a remote
      // stylesheet was already unreachable, and dropping http:/https:
      // here closes `@import url(...)`, the one way an allowed <style>
      // block could have reached out. A SingleFile capture inlines
      // everything it needs, so this costs nothing real.
      "default-src 'none'; img-src http: https: data: cid:; " +
        "style-src 'unsafe-inline'; font-src http: https: data:; " +
        "base-uri 'none'; form-action 'none'",
    );
    setEtag(res, RENDER_VERSION);
    res.send(html);
  }),
);

// ── POST /v1/documents/:id/links ───────────────────────────────────────

documentsRouter.post(
  "/:id/links",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    const body = parseOrThrow(CreateDocumentLinkRequest, req.body ?? {});

    await linkDocumentToTransaction({
      workspaceId: req.ctx.workspaceId,
      documentId: id,
      transactionId: body.transaction_id,
    });

    res.status(204).end();
  }),
);

// ── DELETE /v1/documents/:id/links/:txn_id ─────────────────────────────

documentsRouter.delete(
  "/:id/links/:txn_id",
  asyncHandler(async (req, res) => {
    const { id, txn_id } = parseOrThrow(LinkParams, req.params);
    const removed = await unlinkDocumentFromTransaction({
      workspaceId: req.ctx.workspaceId,
      documentId: id,
      transactionId: txn_id,
    });
    if (!removed) {
      throw new NotFoundProblem("DocumentLink", `${id}→${txn_id}`);
    }
    res.status(204).end();
  }),
);

// ── DELETE /v1/documents/:id ───────────────────────────────────────────
//
// Default: soft delete. Optional flags:
//   ?hard=true               — actually remove row + image file
//   ?cascade=true            — also delete the linked transactions this
//                              document is the LAST live evidence of;
//                              ones another live document supports stay
//   ?cascade=true&hard=true  — full purge (those txns + links + doc + file)
//
// Without cascade the answer is 204. With it, 200 and a
// `CascadeDeleteReport` naming what happened to each linked transaction.

const DeleteQuery = z.object({
  hard: BoolFlag.optional(),
  cascade: BoolFlag.optional(),
});

function flagTrue(v: string | undefined): boolean {
  return v === "true" || v === "1";
}

documentsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    const q = parseOrThrow(DeleteQuery, req.query);
    const hard = flagTrue(q.hard);
    const cascade = flagTrue(q.cascade);

    if (cascade) {
      const report = await cascadeDeleteDocument({
        workspaceId: req.ctx.workspaceId,
        userId: req.ctx.userId,
        documentId: id,
        hard,
      });
      // 200 with a report, not 204: a cascade keeps any transaction that
      // another live document still supports, and the caller has to be
      // able to see that "delete this receipt" left the receipt standing.
      const body: z.infer<typeof CascadeDeleteReport> = {
        document_id: id,
        hard,
        transactions_kept: report.txns_kept,
        transactions_soft_deleted: report.txns_soft_deleted,
        transactions_hard_deleted: report.txns_hard_deleted,
        transactions_skipped: report.txns_skipped,
      };
      // A wish one of them converted loses its proof.
      await settleWishesSafely({ transactionIds: [...report.txns_soft_deleted, ...report.txns_hard_deleted] });
      res.status(200).json(body);
      return;
    }

    if (hard) {
      const removed = await hardDeleteDocument({
        workspaceId: req.ctx.workspaceId,
        documentId: id,
      });
      if (!removed) throw new NotFoundProblem("Document", id);
      res.status(204).end();
      return;
    }

    const ok = await softDeleteDocument({
      workspaceId: req.ctx.workspaceId,
      documentId: id,
    });
    if (!ok) throw new NotFoundProblem("Document", id);
    res.status(204).end();
  }),
);

// ── POST /v1/documents/:id/restore ─────────────────────────────────────

documentsRouter.post(
  "/:id/restore",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    const doc = await restoreDocument({
      workspaceId: req.ctx.workspaceId,
      documentId: id,
    });
    if (!doc) throw new NotFoundProblem("Document", id);
    res.setHeader("ETag", representationEtag(doc));
    res.json(doc);
  }),
);

// ── POST /v1/documents/:id/re-extract ──────────────────────────────────

documentsRouter.post(
  "/:id/re-extract",
  asyncHandler(async (req, res) => {
    const { id } = parseOrThrow(IdOnlyParams, req.params);
    // `?transaction_id=` disambiguates a document linked to more than one
    // transaction (#167) — without it those documents were a permanent
    // 422 and could never be re-derived at all.
    const { transaction_id } = parseOrThrow(
      ReExtractQuery,
      req.query as Record<string, unknown>,
    );
    const out = await reExtractDocument(
      req.ctx.workspaceId,
      req.ctx.userId,
      id,
      { transactionId: transaction_id },
    );
    if (!out) throw new NotFoundProblem("Document", id);
    // A new date can make the transaction a visit to a wished-for place,
    // or stop it being one. The target is decided inside the service, so
    // the workspace is the scope.
    await settleWishesSafely({ workspaceId: req.ctx.workspaceId });
    res.json(out);
  }),
);

// ── OpenAPI registration ───────────────────────────────────────────────

export function registerDocumentsOpenApi(registry: OpenAPIRegistry): void {
  // Ensure component schemas are registered (idempotent — registry
  // deduplicates by z.ZodType identity, which is stable across calls).
  registry.register("Document", Document);
  registry.register("DocumentKind", DocumentKind);
  registry.register("UploadDocumentForm", UploadDocumentForm);
  registry.register("CreateDocumentLinkRequest", CreateDocumentLinkRequest);

  const problemContent = {
    "application/problem+json": { schema: ProblemDetails },
  };

  registry.registerPath({
    method: "post",
    path: "/v1/documents",
    summary: "Upload a document (multipart, sha256 content-dedup)",
    tags: ["documents"],
    request: {
      body: {
        required: true,
        content: {
          "multipart/form-data": { schema: UploadDocumentForm },
        },
      },
    },
    responses: {
      200: {
        description:
          "Duplicate upload detected — returns the existing document row",
        content: { "application/json": { schema: Document } },
      },
      201: {
        description: "Document created",
        headers: {
          Location: { schema: { type: "string" } },
          ETag: { schema: { type: "string" } },
        },
        content: { "application/json": { schema: Document } },
      },
      422: { description: "Validation failed", content: problemContent },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/documents/{id}",
    summary: "Get document metadata",
    tags: ["documents"],
    request: {
      params: z.object({ id: Uuid }),
      query: z.object({
        include_deleted: z
          .enum(["true", "false", "1", "0"])
          .optional()
          .openapi({
            description:
              "Include soft-deleted documents in the response. Default false.",
          }),
      }),
    },
    responses: {
      200: {
        description: "Document",
        headers: { ETag: { schema: { type: "string" } } },
        content: { "application/json": { schema: Document } },
      },
      304: { description: "Not modified (If-None-Match matched)" },
      404: { description: "Not found", content: problemContent },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/documents/{id}/content",
    summary: "Stream document binary content",
    description:
      "A document that belongs to one of the owner's projects or areas has its original " +
      "there, and that original is what is sent: an email is found by its Message-ID, any " +
      "other file by its SHA-256 when a linked transaction names it in " +
      "`metadata.file_originals` or when no stored file is left. Otherwise, and whenever " +
      "the original cannot be asked for, the stored file is sent.",
    tags: ["documents"],
    request: { params: z.object({ id: Uuid }) },
    responses: {
      200: {
        description: "Raw file bytes",
        headers: {
          "X-Document-Source": {
            description: "`original`: read from the owner's project, area or Vault. `stored`: this service's own file.",
            schema: { type: "string", enum: ["original", "stored"] },
          },
        },
        content: {
          "application/octet-stream": {
            schema: { type: "string", format: "binary" },
          },
        },
      },
      404: { description: "Not found", content: problemContent },
      503: {
        description:
          "No stored file is left and the service that holds the original did not answer " +
          "(`mail-original-unavailable`, `file-original-unavailable`). Retry later.",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/documents/{id}/rendered",
    summary:
      "Sanitized HTML rendering of a document for the frontend's " +
      "'Original receipt / email' fold: a decoded receipt_email (.eml) " +
      "body or a sanitized raw text/html document (#137). Served with a " +
      "strict CSP; render inside a sandboxed iframe.",
    tags: ["documents"],
    request: { params: z.object({ id: Uuid }) },
    responses: {
      200: {
        description: "Sanitized HTML (email body or text/html document)",
        content: {
          "text/html": { schema: { type: "string" } },
        },
      },
      404: { description: "Not found / no file / empty render", content: problemContent },
      422: {
        description:
          "Document has no HTML rendering (neither receipt_email nor " +
          "text/html); code document-not-renderable",
        content: problemContent,
      },
      503: {
        description:
          "No stored file is left and the service that holds the original did not answer " +
          "(`mail-original-unavailable`, `file-original-unavailable`). Retry later.",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/documents/{id}/links",
    summary: "Link a document to a transaction (idempotent)",
    tags: ["documents"],
    request: {
      params: z.object({ id: Uuid }),
      body: {
        required: true,
        content: { "application/json": { schema: CreateDocumentLinkRequest } },
      },
    },
    responses: {
      204: { description: "Linked (or already linked — idempotent)" },
      404: {
        description: "Document or transaction not found",
        content: problemContent,
      },
      422: { description: "Validation failed", content: problemContent },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/documents/{id}/links/{txn_id}",
    summary: "Unlink a document from a transaction",
    tags: ["documents"],
    request: {
      params: z.object({ id: Uuid, txn_id: Uuid }),
    },
    responses: {
      204: { description: "Unlinked" },
      404: { description: "Link not found", content: problemContent },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/documents/{id}",
    summary:
      "Delete a document. Soft-deletes by default; ?hard=true removes the row and quarantines the file under .trash/; ?cascade=true also handles linked transactions.",
    description:
      "Default: soft delete (sets deleted_at). " +
      "?hard=true: hard delete (row removed; file moved to <uploads_dir>/.trash/<timestamp>__<basename>, NOT unlinked); requires no remaining links unless ?cascade=true is also set. " +
      "?cascade=true: also deletes each linked transaction for which this document is the LAST LIVE EVIDENCE. " +
      "A transaction that another non-deleted document still supports is kept — deleting one of an invoice + payment-confirmation pair does not delete the purchase. " +
      "A transaction that is already soft-deleted is left as it is and reported under `transactions_skipped`, whatever other documents it has; it is never reported as kept. " +
      "Of the remaining transactions that are not kept: posted ones are soft-deleted, draft/error ones are hard-deleted, and a reconciled one aborts the whole operation with 409 (unreconcile first). " +
      "The document itself is soft-deleted and its link rows stay, so restoring it restores the association. " +
      "?cascade=true&hard=true: the transactions no other non-deleted document supports are hard-deleted (postings cascade), soft-deleted ones included; kept transactions, and soft-deleted ones another document supports, are only unlinked from this document (a `document_unlinked` event records it). " +
      "The document row is removed and the image file is moved to .trash/ (never unlinked). " +
      "A cascade answers 200 with a report of what happened to each linked transaction; check `transactions_kept` before telling a user the receipt is gone.",
    tags: ["documents"],
    request: {
      params: z.object({ id: Uuid }),
      query: z.object({
        hard: z.enum(["true", "false", "1", "0"]).optional().openapi({
          description:
            "Hard-delete the row and quarantine the on-disk image into <uploads_dir>/.trash/. " +
            "The image is moved, not unlinked — recoverable by hand. Default false.",
        }),
        cascade: z.enum(["true", "false", "1", "0"]).optional().openapi({
          description:
            "Also delete the linked transactions this document is the last live evidence of; " +
            "transactions another live document supports are kept. Combine with hard=true for full purge.",
        }),
      }),
    },
    responses: {
      200: {
        description:
          "Cascade (`?cascade=true`) done. The body says which linked transactions were deleted and which were kept.",
        content: { "application/json": { schema: CascadeDeleteReport } },
      },
      204: { description: "Deleted (no cascade requested)" },
      404: { description: "Not found", content: problemContent },
      409: {
        description:
          "`document-has-links`: hard delete refused because the document has links (use cascade). " +
          "`cascade-blocked-reconciled`: cascade refused because a transaction it would delete is reconciled. " +
          "`concurrent-update`: the cascade collided with another request changing the same records; nothing was changed, retry after `Retry-After`.",
        content: problemContent,
      },
      422: {
        description:
          "`hard` or `cascade` is not one of `true`, `1`, `false`, `0`.",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/documents/{id}/restore",
    summary: "Restore a soft-deleted document",
    tags: ["documents"],
    request: { params: z.object({ id: Uuid }) },
    responses: {
      200: {
        description: "Restored",
        content: { "application/json": { schema: Document } },
      },
      404: {
        description: "Document not found or not deleted",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/documents/{id}/re-extract",
    summary: "Re-OCR the receipt and UPDATE the linked transaction in place.",
    description:
      "Phase 4c of the 3-layer rollout (#80 / #91). Spawns `claude -p` " +
      "with a narrow re-extract prompt; the agent reads the cached " +
      "image bytes and refreshes `transactions.{payee, occurred_on, " +
      "occurred_at, metadata.extraction}` plus `documents.{ocr_text, " +
      "ocr_model_version}`. **Out of scope**: postings, place_id, " +
      "merchant_id, document_links — those have their own paths. " +
      "**Layer-3 shielded**: HARD fields (status, narration, trip_id, " +
      "identity columns) never touched; SOFT fields (occurred_on, " +
      "occurred_at, payee) protected by `metadata.user_edited.<field>` " +
      "CASE expressions, so user PATCH overrides survive. " +
      "For `.eml` / `text/html` documents the body is MIME-decoded and " +
      "linearized server-side and inlined into the prompt (#167) — the " +
      "agent does not decode it itself. The response's `outcome` field " +
      "is the completion signal; do NOT infer success from " +
      "`re_extracted_at` advancing.",
    tags: ["documents"],
    request: {
      params: z.object({ id: Uuid }),
      query: z.object({
        transaction_id: Uuid.optional().openapi({
          description:
            "Which linked transaction to re-derive. Required only when " +
            "the document links to more than one transaction; without it " +
            "such a document 422s with `document-multiple-transactions`.",
        }),
      }),
    },
    responses: {
      200: {
        description: "Re-extract committed",
        content: { "application/json": { schema: ReExtractDocumentResponse } },
      },
      404: {
        description: "Document not found or soft-deleted",
        content: problemContent,
      },
      422: {
        description:
          "`document-no-file-path` (row has no file_path), " +
          "`document-file-missing` (file_path does not resolve on disk — " +
          "checked BEFORE spawning the agent), `document-no-transaction` " +
          "(zero linked transactions), `document-multiple-transactions` " +
          "(more than one and no `?transaction_id=`), or " +
          "`re-extract-agent-error` (the agent printed `ERROR <reason>` " +
          "and wrote nothing; `detail` carries its reason).",
        content: problemContent,
      },
    },
  });
}
