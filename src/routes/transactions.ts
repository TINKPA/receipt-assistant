/**
 * HTTP routes for `/v1/transactions` (CRUD + void + reconcile + bulk +
 * nested postings).
 *
 * The heavy lifting — DB transaction wrapping, balance-trigger error
 * translation, audit-log writes — lives in `transactions.service.ts`.
 *
 * Error handling: every handler is an `async (req, res, next)` that
 * forwards thrown `HttpProblem`s to `next(err)` — the final
 * `problemHandler` in `app.ts` serializes them as 7807.
 */
import express, { Router, type Request, type Response, type NextFunction } from "express";
import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { db } from "../db/client.js";
import { transactions } from "../schema/index.js";
import { eq, and } from "drizzle-orm";
import {
  CreateTransactionRequest,
  UpdateTransactionRequest,
  NearDupReviewRequest,
  NearDupReviewResponse,
  UnreconcileTransactionRequest,
  UpdatePostingRequest,
  NewPosting,
  NewTransactionItem,
  AddTransactionItemsRequest,
  AddTransactionItemsResponse,
  ListTransactionsQuery,
  BulkRequest,
  Transaction as TransactionSchema,
  Posting as PostingSchema,
  TransactionItem,
  BulkResponse,
} from "../schemas/v1/transaction.js";
import { parseOrThrow } from "../http/validate.js";
import {
  requireIfMatch,
  ifNoneMatchSatisfied,
  transactionEtag,
  parseTransactionEtag,
  fullTransactionEtag,
} from "../http/etag.js";
import {
  PreconditionRequiredProblem,
  NotFoundProblem,
  HttpProblem,
  VersionMismatchProblem,
  renderProblem,
} from "../http/problem.js";
import { idempotencyMiddleware } from "../http/idempotency.js";
import { assertCursorShape, emitNextLink } from "../http/pagination.js";
import {
  createTransaction,
  getTransaction,
  listTransactions,
  updateTransaction,
  deleteTransaction,
  softDeleteTransaction,
  restoreTransaction,
  dismissNearDupFlag,
  reconcileTransaction,
  unreconcileTransaction,
  addTransactionItems,
  addPosting,
  updatePosting,
  deletePosting,
} from "./transactions.service.js";
import { ProblemDetails, paginated, IdParam, Uuid } from "../schemas/v1/common.js";
import { SERVER_OWNED_TX_METADATA_KEYS } from "../projection/metadata-patch.js";
import { settleWishesSafely } from "../wish/loop.js";

export const transactionsRouter: Router = Router();

// Parse `application/merge-patch+json` bodies on PATCH routes. The app-
// level `express.json()` only covers `application/json`; patch requests
// using the RFC 7396 content type would otherwise arrive with an empty
// body. Harmless on non-PATCH methods — only fires when the header is
// present.
transactionsRouter.use(
  express.json({ type: "application/merge-patch+json", limit: "25mb" }),
);

/**
 * A transaction's ETag is its version plus the state of its linked
 * documents (`transactionEtag` in http/etag.ts says why). Every response
 * that returns the full row sets it from that row.
 */
function setTransactionEtag(
  res: Response,
  row: {
    version: number;
    documents: ReadonlyArray<{ id: string; deleted_at: string | null }>;
  },
): string {
  const etag = transactionEtag(row.version, row.documents);
  res.setHeader("ETag", etag);
  return etag;
}

/** If-Match on a transaction: the version part of the tag is what counts. */
function requireTransactionIfMatch(req: Request, currentVersion: number): void {
  requireIfMatch(req, currentVersion, parseTransactionEtag);
}

// Helper: load current version (for If-Match check) before mutation.
async function loadVersion(
  workspaceId: string,
  id: string,
): Promise<number> {
  const rows = await db
    .select({ version: transactions.version })
    .from(transactions)
    .where(
      and(eq(transactions.id, id), eq(transactions.workspaceId, workspaceId)),
    );
  if (rows.length === 0) throw new NotFoundProblem("Transaction", id);
  return Number(rows[0]!.version);
}

// ── POST /v1/transactions ──────────────────────────────────────────────

transactionsRouter.post(
  "/",
  idempotencyMiddleware(),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.header("Idempotency-Key")) {
        throw new PreconditionRequiredProblem("Idempotency-Key");
      }
      const body = parseOrThrow(CreateTransactionRequest, req.body);
      const result = await createTransaction(
        req.ctx.workspaceId,
        req.ctx.userId,
        body,
      );
      // This body carries no place, merchant or items, so today nothing it
      // books can convert a wish; the check is here for when it does.
      await settleWishesSafely({ transactionIds: [result.id] });
      res.setHeader("Location", `/v1/transactions/${result.id}`);
      setTransactionEtag(res, result);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── GET /v1/transactions ───────────────────────────────────────────────

transactionsRouter.get(
  "/",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Zod's z.coerce.boolean() treats any non-empty string as `true`,
      // including the literal "false". Normalize the raw query string
      // BEFORE parsing so `has_document=false` → boolean false.
      const raw = { ...(req.query as Record<string, unknown>) };
      if (typeof raw.has_document === "string") {
        const lower = (raw.has_document as string).toLowerCase();
        if (lower === "false" || lower === "0") raw.has_document = false;
        else if (lower === "true" || lower === "1") raw.has_document = true;
      }
      const query = parseOrThrow(ListTransactionsQuery, raw);
      // Current cursors are { sort, value, at?, id }; ones issued before
      // sort was recorded are { occurred_on, id }.
      assertCursorShape(query.cursor, ["sort", "value", "id"], ["occurred_on", "id"]);
      const result = await listTransactions(req.ctx.workspaceId, query);
      emitNextLink(req, res, result.next_cursor);
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions:bulk (aliased /v1/transactions/bulk) ─────────
//
// Epic #28 specifies the Google AEIP-style colon-verb form
// `/v1/transactions:bulk`. Express 5 mounts at a segment boundary, so
// `/v1/transactions:bulk` is not reachable via `app.use("/v1/transactions", router)`.
// We expose the feature at the equivalent `/v1/transactions/bulk` path
// (also documented in OpenAPI) so existing clients can use it today;
// once the mount is consolidated the colon form can be added as a 308
// redirect alias.

transactionsRouter.post(
  "/bulk",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = parseOrThrow(BulkRequest, req.body);
      const results: Array<{ index: number; status: number; body: unknown }> = [];

      for (let i = 0; i < body.operations.length; i++) {
        const op = body.operations[i]!;
        try {
          const expected = parseTransactionEtag(op.if_match);
          if (expected === null) {
            throw new VersionMismatchProblem(await loadVersion(req.ctx.workspaceId, op.id), undefined);
          }
          if (op.op === "update") {
            const out = await updateTransaction(
              req.ctx.workspaceId,
              req.ctx.userId,
              op.id,
              expected,
              op.patch,
            );
            await settleWishesSafely({ transactionIds: [op.id] });
            results.push({ index: i, status: 200, body: out });
          } else if (op.op === "reconcile") {
            const out = await reconcileTransaction(
              req.ctx.workspaceId,
              req.ctx.userId,
              op.id,
              expected,
            );
            results.push({ index: i, status: 200, body: out });
          }
        } catch (err) {
          // Same mapping (and the same logging) as a top-level failure:
          // a per-item error must not carry SQL out inside a 200 either.
          // (Status and body only: a per-item entry has no headers.)
          const { status, body } = renderProblem(err, req);
          results.push({ index: i, status, body });
        }
      }

      res.status(200).json({ results });
    } catch (err) {
      next(err);
    }
  },
);

// ── GET /v1/transactions/:id ───────────────────────────────────────────

transactionsRouter.get(
  "/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const result = await getTransaction(req.ctx.workspaceId, id);
      // The tag covers the documents too: a revalidation after one of
      // them was deleted, restored, linked or unlinked must not be a 304.
      const etag = setTransactionEtag(res, result);
      if (ifNoneMatchSatisfied(req, etag)) {
        res.status(304).end();
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── PATCH /v1/transactions/:id ─────────────────────────────────────────

transactionsRouter.patch(
  "/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const ct = req.header("Content-Type") ?? "";
      const ctBase = ct.split(";")[0]!.trim().toLowerCase();
      if (ctBase && ctBase !== "application/merge-patch+json" && ctBase !== "application/json") {
        throw new HttpProblem(
          415,
          "unsupported-media-type",
          "Unsupported Media Type",
          `Content-Type must be application/merge-patch+json or application/json; got ${ctBase}`,
        );
      }

      const currentVersion = await loadVersion(req.ctx.workspaceId, id);
      requireTransactionIfMatch(req, currentVersion);

      const patch = parseOrThrow(UpdateTransactionRequest, req.body);
      const result = await updateTransaction(
        req.ctx.workspaceId,
        req.ctx.userId,
        id,
        currentVersion,
        patch,
      );
      // A date, status or flow edit can make it a visit to a wished-for
      // place, or stop it being one.
      await settleWishesSafely({ transactionIds: [id] });
      setTransactionEtag(res, result);
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── DELETE /v1/transactions/:id ────────────────────────────────────────
//
// Default: reversible soft delete (sets deleted_at; restorable via
// POST /:id/restore). `?hard=true`: physical delete — rows + postings +
// document_links cascade, irreversible. `reconciled` rejects either way
// (must unreconcile first).

const TxnDeleteQuery = z.object({
  hard: z.union([z.literal("true"), z.literal("1"), z.literal("false"), z.literal("0")]).optional(),
});

transactionsRouter.delete(
  "/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const q = parseOrThrow(TxnDeleteQuery, req.query);
      const hard = q.hard === "true" || q.hard === "1";
      const currentVersion = await loadVersion(req.ctx.workspaceId, id);
      requireTransactionIfMatch(req, currentVersion);
      // Unlike the other writes, a delete sent with the whole tag must
      // match its documents part too (checked under the row lock): a
      // delete is the one write that undoes a document linked since the
      // client read the row. See `transactionEtag` in http/etag.ts.
      const expectedEtag = fullTransactionEtag(req.header("If-Match")) ?? undefined;
      // Default: reversible soft delete (deleted_at). ?hard=true: physical
      // delete. Reconciled transactions reject either way (unreconcile first).
      if (hard) {
        await deleteTransaction(req.ctx.workspaceId, id, currentVersion, {
          userId: req.ctx.userId,
          expectedEtag,
        });
      } else {
        await softDeleteTransaction(req.ctx.workspaceId, id, currentVersion, {
          userId: req.ctx.userId,
          expectedEtag,
        });
      }
      // A wish this purchase converted loses its proof.
      await settleWishesSafely({ transactionIds: [id] });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions/:id/restore ──────────────────────────────────

transactionsRouter.post(
  "/:id/restore",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const currentVersion = await loadVersion(req.ctx.workspaceId, id);
      requireTransactionIfMatch(req, currentVersion);
      const result = await restoreTransaction(
        req.ctx.workspaceId,
        id,
        currentVersion,
        { userId: req.ctx.userId },
      );
      await settleWishesSafely({ transactionIds: [id] });
      setTransactionEtag(res, result);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions/:id/reconcile ────────────────────────────────

transactionsRouter.post(
  "/:id/reconcile",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const currentVersion = await loadVersion(req.ctx.workspaceId, id);
      requireTransactionIfMatch(req, currentVersion);
      const result = await reconcileTransaction(
        req.ctx.workspaceId,
        req.ctx.userId,
        id,
        currentVersion,
      );
      setTransactionEtag(res, result);
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions/:id/unreconcile ──────────────────────────────

transactionsRouter.post(
  "/:id/unreconcile",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const body = parseOrThrow(UnreconcileTransactionRequest, req.body ?? {});
      const currentVersion = await loadVersion(req.ctx.workspaceId, id);
      requireTransactionIfMatch(req, currentVersion);
      const result = await unreconcileTransaction(
        req.ctx.workspaceId,
        req.ctx.userId,
        id,
        currentVersion,
        body.reason,
      );
      setTransactionEtag(res, result);
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions/:id/postings ─────────────────────────────────

transactionsRouter.post(
  "/:id/postings",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const body = parseOrThrow(NewPosting, req.body);
      const currentVersion = await loadVersion(req.ctx.workspaceId, id);
      requireTransactionIfMatch(req, currentVersion);
      const result = await addPosting(
        req.ctx.workspaceId,
        req.ctx.userId,
        id,
        currentVersion,
        body,
      );
      await settleWishesSafely({ transactionIds: [id] });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions/:id/items ────────────────────────────────────
//
// Manual line-item backfill (#183 Phase 2). Deliberately NOT If-Match
// guarded: items are append-only, ledger-neutral (no postings written,
// head row untouched, `version` unchanged), so there is no payload to
// clobber — same reasoning as /near-dup-review. Supply an explicit
// `line_no` when you need a safe retry key; a repeat then 409s instead
// of duplicating the line.

transactionsRouter.post(
  "/:id/items",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      const body = parseOrThrow(AddTransactionItemsRequest, req.body);
      const result = await addTransactionItems(
        req.ctx.workspaceId,
        req.ctx.userId,
        id,
        body.items,
      );
      // A line with a wished-for product converts a thing wish.
      if (body.items.some((i) => i.product_id)) await settleWishesSafely({ transactionIds: [id] });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── PATCH /v1/transactions/:tid/postings/:pid ──────────────────────────

transactionsRouter.patch(
  "/:tid/postings/:pid",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const params = parseOrThrow(
        z.object({ tid: Uuid, pid: Uuid }),
        req.params,
      );
      const patch = parseOrThrow(UpdatePostingRequest, req.body);
      const currentVersion = await loadVersion(req.ctx.workspaceId, params.tid);
      requireTransactionIfMatch(req, currentVersion);
      const result = await updatePosting(
        req.ctx.workspaceId,
        req.ctx.userId,
        params.tid,
        params.pid,
        currentVersion,
        patch,
      );
      // Postings decide whether it is money going out.
      await settleWishesSafely({ transactionIds: [params.tid] });
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ── DELETE /v1/transactions/:tid/postings/:pid ─────────────────────────

transactionsRouter.delete(
  "/:tid/postings/:pid",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const params = parseOrThrow(
        z.object({ tid: Uuid, pid: Uuid }),
        req.params,
      );
      const currentVersion = await loadVersion(req.ctx.workspaceId, params.tid);
      requireTransactionIfMatch(req, currentVersion);
      await deletePosting(
        req.ctx.workspaceId,
        req.ctx.userId,
        params.tid,
        params.pid,
        currentVersion,
      );
      await settleWishesSafely({ transactionIds: [params.tid] });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

// ── POST /v1/transactions/:id/near-dup-review ──────────────────────────

transactionsRouter.post(
  "/:id/near-dup-review",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = parseOrThrow(IdParam, req.params);
      parseOrThrow(NearDupReviewRequest, req.body ?? {});
      // No If-Match: clearing a review flag is an idempotent, last-write-
      // wins toggle with no payload to clobber — unlike void/reconcile,
      // which mutate ledger state.
      const out = await dismissNearDupFlag(
        req.ctx.workspaceId,
        req.ctx.userId,
        id,
      );
      if (!out) throw new NotFoundProblem("Flagged transaction", id);
      res.json(out);
    } catch (err) {
      next(err);
    }
  },
);

// ── OpenAPI registration ───────────────────────────────────────────────

/** Shared prose for the posting add / update endpoints. The rules are
 *  enforced in `resolvePostingMoney` and `assertPostingsMutable`
 *  (transactions.service.ts). */
const POSTING_MUTATION_RULES =
  "Refused with 409 while the transaction is `reconciled` (`errors/transaction-reconciled` — " +
  "unreconcile first) or soft-deleted (`errors/transaction-deleted` — restore first).\n\n" +
  "`amount_minor` and `amount_base_minor` are kept consistent:\n" +
  "- **Base-currency posting** — the server sets `amount_base_minor = amount_minor` and " +
  "`fx_rate = null`. Omit both; a different `amount_base_minor` is a 422.\n" +
  "- **Foreign-cash posting** — `fx_rate` and `amount_base_minor` are required together.\n" +
  "- **Points posting** — supply both, or neither to apply the programme valuation.\n\n" +
  "`amount_base_minor` must not have the opposite sign to `amount_minor`.";

export function registerTransactionsOpenApi(registry: OpenAPIRegistry): void {
  registry.register("Transaction", TransactionSchema);
  registry.register("Posting", PostingSchema);
  registry.register("TransactionItem", TransactionItem);
  registry.register("NewTransactionItem", NewTransactionItem);
  registry.register("AddTransactionItemsRequest", AddTransactionItemsRequest);
  registry.register("AddTransactionItemsResponse", AddTransactionItemsResponse);
  registry.register("BulkResponse", BulkResponse);

  const problemContent = {
    "application/problem+json": { schema: ProblemDetails },
  };

  registry.registerPath({
    method: "post",
    path: "/v1/transactions",
    summary: "Create a transaction",
    tags: ["transactions"],
    request: {
      headers: z.object({ "Idempotency-Key": z.string() }),
      body: {
        content: { "application/json": { schema: CreateTransactionRequest } },
      },
    },
    responses: {
      201: {
        description: "Created",
        content: { "application/json": { schema: TransactionSchema } },
      },
      409: { description: "Idempotency conflict", content: problemContent },
      422: { description: "Validation failed", content: problemContent },
      428: { description: "Idempotency-Key required", content: problemContent },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/transactions",
    summary: "List transactions",
    tags: ["transactions"],
    request: { query: ListTransactionsQuery },
    responses: {
      200: {
        description: "OK",
        content: {
          "application/json": { schema: paginated(TransactionSchema) },
        },
      },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/transactions/{id}",
    summary: "Get a transaction",
    description:
      "The response `ETag` is `W/\"<version>-<documents tag>\"`. It changes when `version` does " +
      "and also when the transaction's `documents` do — one is linked, unlinked, soft-deleted " +
      "or restored — which `version` alone does not record. Treat it as opaque and send it " +
      "back as `If-Match` on a write. `If-Match` compares the version part only, so an edit made " +
      "after a document change is applied rather than refused, and the bare `W/\"<version>\"` " +
      "form (built from the body's `version`) is accepted as well. The exception is DELETE, " +
      "which compares the whole tag when it is sent whole (see that operation).",
    tags: ["transactions"],
    request: { params: z.object({ id: Uuid }) },
    responses: {
      200: {
        description: "OK",
        headers: { ETag: { schema: { type: "string" } } },
        content: { "application/json": { schema: TransactionSchema } },
      },
      304: { description: "Not Modified (`If-None-Match` named the current ETag)" },
      404: { description: "Not Found", content: problemContent },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/transactions/{id}",
    summary: "Patch transaction head fields",
    description:
      "JSON Merge Patch (RFC 7396). A field the body does not name is left alone.\n\n" +
      "**`metadata` merges, it does not replace.** Objects merge recursively, a `null` value " +
      "removes that key, any other value replaces it, and `metadata: {}` changes nothing. " +
      "Send only the keys you mean to change.\n\n" +
      "**Server-owned metadata keys cannot be changed here.** These are provenance and " +
      "bookkeeping the server maintains: " +
      SERVER_OWNED_TX_METADATA_KEYS.map((k) => `\`${k}\``).join(", ") +
      ". A patch that would change or remove one is refused with 422 (violation code " +
      "`server_owned`); echoing a key back with its current value is a no-op and is accepted, " +
      "so a client may GET the object, change its own keys and PATCH the whole object back.\n\n" +
      "**Where the original is kept.** For a document whose original is in one of the owner's " +
      "projects, areas or Vault, a client sets `orbit_unit` (the project or area) and " +
      "`mail_originals` (`[{message_id, path}]`) or, for a scan, photo, PDF or saved page, " +
      "`file_originals` (`[{sha256, path}]`). The key finds the original; `path` is where it " +
      "was when recorded. An array replaces the stored one, so send every entry.\n\n" +
      "Patching `payee`, `occurred_on` or `occurred_at` sets `metadata.user_edited.<field>`, " +
      "which keeps re-extract from overwriting the value.\n\n" +
      "A patch that changes nothing returns 200 without bumping `version`.",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
      body: {
        content: {
          "application/merge-patch+json": { schema: UpdateTransactionRequest },
        },
      },
    },
    responses: {
      200: {
        description: "OK",
        content: { "application/json": { schema: TransactionSchema } },
      },
      412: { description: "Version mismatch", content: problemContent },
      422: {
        description:
          "Validation failed, or the patch would change a server-owned metadata key",
        content: problemContent,
      },
      428: { description: "If-Match required", content: problemContent },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/transactions/{id}",
    summary: "Delete a transaction",
    description:
      "Default: reversible soft delete (sets deleted_at; the row drops out of every " +
      "money query but is restorable via POST /:id/restore). ?hard=true forces a physical " +
      "delete (postings + document_links cascade; irreversible). Reconciled transactions " +
      "reject either way — unreconcile first.\n\n" +
      "Unlike the other writes, a delete sent with the whole ETag (`W/\"<version>-<documents tag>\"`) " +
      "must match it whole: if a document was linked, unlinked, deleted or restored since the tag " +
      "was issued, the answer is 412 and nothing is deleted, so a delete cannot silently undo a " +
      "receipt attached in the meantime. The bare `W/\"<version>\"` form is held to the version only.",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
      query: z.object({
        hard: z.enum(["true", "false", "1", "0"]).optional().openapi({
          description:
            "Force a physical delete instead of the default soft delete. Reconciled is still rejected.",
        }),
      }),
    },
    responses: {
      204: { description: "Deleted" },
      404: { description: "Not found (or, for a soft delete, already deleted)", content: problemContent },
      409: {
        description: "Transaction is reconciled — unreconcile first.",
        content: problemContent,
      },
      412: {
        description:
          "`If-Match` is stale: the version moved, or (whole tag only) the transaction's documents changed since it was issued. Re-fetch and retry.",
        content: problemContent,
      },
      422: { description: "`hard` is not one of `true`, `1`, `false`, `0`.", content: problemContent },
      428: { description: "If-Match required", content: problemContent },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/{id}/restore",
    summary: "Restore a soft-deleted transaction",
    description: "Clears deleted_at so the transaction counts again. 404 if it wasn't deleted.",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
    },
    responses: {
      200: {
        description: "Restored transaction",
        content: { "application/json": { schema: TransactionSchema } },
      },
      404: { description: "Not found / not deleted", content: problemContent },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/{id}/near-dup-review",
    summary: "Resolve a near-duplicate review flag (#134 branch 4); v1 action: dismiss",
    description:
      "Clears metadata.near_dup_check.flagged_for_review and stamps reviewed_at: a person has looked. It " +
      "changes no posting. On a duplicate flag, dismiss means the two are distinct purchases. On a " +
      "mixed-tender flag (the reason starts with \"mixed tender\"), what the tenders paid stays on Credit Card: " +
      "book the split with the postings endpoints first if it matters, then dismiss.",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      body: {
        content: { "application/json": { schema: NearDupReviewRequest } },
      },
    },
    responses: {
      200: {
        description: "Flag cleared",
        content: { "application/json": { schema: NearDupReviewResponse } },
      },
      404: { description: "Not found or not flagged", content: problemContent },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/{id}/reconcile",
    summary: "Reconcile a posted transaction",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
    },
    responses: {
      200: {
        description: "OK",
        content: { "application/json": { schema: TransactionSchema } },
      },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/{id}/unreconcile",
    summary: "Unreconcile a transaction (reconciled → posted)",
    description:
      "Pure state flip: `reconciled` → `posted`, with an audit event. Match-side state (e.g. bank-line associations) is intentionally NOT cleaned up here — callers compose this with their own match cleanup. Used as the escape hatch before `DELETE /v1/transactions/:id?hard=true` or `DELETE /v1/documents/:id?cascade=true&hard=true` on a reconciled row.",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
      body: {
        content: { "application/json": { schema: UnreconcileTransactionRequest } },
      },
    },
    responses: {
      200: {
        description: "OK",
        content: { "application/json": { schema: TransactionSchema } },
      },
      409: {
        description: "Transaction is not in reconciled state",
        content: problemContent,
      },
      412: { description: "Version mismatch", content: problemContent },
      428: { description: "If-Match required", content: problemContent },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/bulk",
    summary: "Bulk update/reconcile",
    tags: ["transactions"],
    request: {
      body: { content: { "application/json": { schema: BulkRequest } } },
    },
    responses: {
      200: {
        description: "Per-op results",
        content: { "application/json": { schema: BulkResponse } },
      },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/{id}/postings",
    summary: "Add a posting to a transaction",
    description: POSTING_MUTATION_RULES,
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
      body: { content: { "application/json": { schema: NewPosting } } },
    },
    responses: {
      201: {
        description: "Posting added",
        content: { "application/json": { schema: PostingSchema } },
      },
      409: {
        description: "Transaction is reconciled or soft-deleted",
        content: problemContent,
      },
      422: {
        description: "Imbalance, unknown account, or inconsistent amounts",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/v1/transactions/{id}/items",
    summary: "Add manually-entered line items to a transaction",
    description:
      "Manual backfill for a purchase with no receipt to OCR (#183). Before this endpoint, " +
      "`transaction_items` had exactly one writer — the ingest agent — so a transaction created " +
      "via `POST /v1/transactions` could never gain line items, a product-catalog link, or a " +
      "Things entry.\n\n" +
      "**Provenance.** Rows created here are stamped `source='manual'` and left with a NULL " +
      "`extraction_version` (\"no prompt produced this row\"). Both are real columns — read them " +
      "instead of string-matching `metadata.source`, and do NOT write a `'manual'` sentinel into " +
      "`extraction_version`.\n\n" +
      "**Not ledger-mutating.** No postings are written and the head row is untouched, so " +
      "`version` does not change and no `If-Match` is required. It is the caller's job to keep " +
      "the postings consistent with the lines they type — the sum of `effective_total_minor` is " +
      "NOT reconciled against the postings.\n\n" +
      "`effective_total_minor` (`line_total + tax + tip - discount`) is a generated column and is " +
      "echoed back computed by the database, never accepted from the client.\n\n" +
      "Lines join the transaction's current live `extraction_run` so they read back alongside " +
      "existing items. Omit `line_no` to append after the highest live line; supply it to make " +
      "the call safely retryable (a repeat 409s rather than duplicating).",
    tags: ["transactions"],
    request: {
      params: z.object({ id: Uuid }),
      body: {
        content: {
          "application/json": { schema: AddTransactionItemsRequest },
        },
      },
    },
    responses: {
      201: {
        description: "Items created",
        content: {
          "application/json": { schema: AddTransactionItemsResponse },
        },
      },
      404: { description: "Transaction not found", content: problemContent },
      409: {
        description:
          "line_no already used in the live extraction run, or the transaction is soft-deleted",
        content: problemContent,
      },
      422: {
        description:
          "Validation failed — unknown product_id, duplicate line_no in the request, or an " +
          "un-inferrable currency (transaction has no postings, or they span several currencies)",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/v1/transactions/{tid}/postings/{pid}",
    summary: "Update a posting",
    description:
      POSTING_MUTATION_RULES +
      "\n\nA patch that names any of `amount_minor`, `currency`, `fx_rate` or " +
      "`amount_base_minor` restates the whole pair under the rules above, so the native " +
      "amount cannot change while the base amount stays behind. A patch of only `memo` " +
      "and/or `account_id` leaves the amounts alone; `account_id` must be an account in " +
      "this workspace. A patch that changes nothing returns 200 without bumping `version`.",
    tags: ["transactions"],
    request: {
      params: z.object({ tid: Uuid, pid: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
      body: {
        content: { "application/json": { schema: UpdatePostingRequest } },
      },
    },
    responses: {
      200: {
        description: "Updated",
        content: { "application/json": { schema: PostingSchema } },
      },
      409: {
        description: "Transaction is reconciled or soft-deleted",
        content: problemContent,
      },
      422: {
        description: "Imbalance, unknown account, or inconsistent amounts",
        content: problemContent,
      },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/v1/transactions/{tid}/postings/{pid}",
    summary: "Delete a posting",
    tags: ["transactions"],
    request: {
      params: z.object({ tid: Uuid, pid: Uuid }),
      headers: z.object({ "If-Match": z.string() }),
    },
    responses: {
      204: { description: "Deleted" },
      409: {
        description: "Transaction is reconciled or soft-deleted",
        content: problemContent,
      },
      422: { description: "Would leave <2 postings", content: problemContent },
    },
  });
}
