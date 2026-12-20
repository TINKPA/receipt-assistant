/**
 * Attach or insert: the duplicate decision for one receipt record, made in
 * code (wave 1; docs/server-writer.md, "Attach or insert"). Pure: it reads
 * only the record and the candidates `candidates.ts` found under the
 * workspace apply lock.
 *
 * The legacy agent made this call itself (prompt Phase 4a.0) from a Turn
 * A read that gave it payee, date and the five identifiers. Code sees
 * those, plus card last-4, the time and the line items, and reaches the
 * same answer every time. The rules, in order:
 *
 *   0. DIRECTION GATE. A candidate whose money moved the other way is
 *      dropped: its `metadata.flow`, else its legs (an income leg is
 *      income, an expense leg negative is a refund, positive or zero a
 *      purchase), and `flowsDisagree` from `src/reconcile/dedup.ts` as the
 *      second line, as reconcile uses it. A candidate whose direction
 *      cannot be read (legs of both kinds, or neither) is dropped too:
 *      attaching across directions loses a money event. A refund whose
 *      dropped candidates include exactly one purchase sharing an
 *      identifier value names it in `refund_of`; several such purchases
 *      give `refund_of_dropped` instead.
 *      Also dropped: a candidate found only by amount when the total is 0
 *      (#205; `candidates.ts` does not look, this keeps the rule if a
 *      caller passes one anyway).
 *   1. NO CANDIDATE LEFT: insert. `near_dup_check` is still written when
 *      a perceptually similar document existed (verdict `distinct`: it was
 *      dropped by the direction gate).
 *   2. STRONG MATCH. `strong(c)` needs the same merchant (equal `brand_id`
 *      through the merchant row, or equal normalised payee, or equal
 *      normalised `metadata.merchant.canonical_name`) and one of:
 *        (i) no identifier conflict (no shared key carries different
 *            values) and a tiebreaker: an identifier match (the same value
 *            under the same key, or the same value of 6 or more characters
 *            under two different keys) with the same total in the record's
 *            currency and no conflicting card last-4, or the hard tuple
 *            (both card last-4 present and equal, both times present and
 *            equal to the minute, equal total, equal multisets of line
 *            totals with items on both);
 *        (ii) ONE MISREAD KEY, tiebreaker `hard_tuple_misread`: exactly one
 *            key conflicts, and its two values are at least
 *            `MISREAD_MIN_LENGTH` characters long, have the same length
 *            after trimming and differ in exactly one character; at least
 *            two OTHER keys match under the same key, with two different
 *            values, and one of them is a per-charge key
 *            (`PER_CHARGE_KEYS`: payment_id, approval_code); the hard tuple
 *            holds; no card conflict. Two readings of one photo once agreed
 *            on the total, the time to the second, the card, every line
 *            total, the invoice number and the approval code, and differed
 *            in one digit of the order number: an OCR slip, and the
 *            purchase was booked twice until review. The attach flags the
 *            TARGET for review (`reviewFlag`), naming the key, so a person
 *            picks the right reading or books the second charge.
 *        (iii) TWO ISSUERS, tiebreaker `issuer_pair` (#291): the same
 *            total, no identifier conflict, no card conflict, both times
 *            present and at most `ISSUER_PAIR_MAX_MINUTES` apart, and the
 *            record's document comes from another email issuer than every
 *            document of the candidate (sender domains, `emailIssuer`).
 *            A merchant's receipt and the payment processor's receipt
 *            for one checkout (Uber's trip email, paid with PayPal, and
 *            PayPal's "your payment to Uber has been processed", funded by
 *            a card) can never meet (i): neither prints the other's
 *            number, the merchant never sees the funding card, and the
 *            processor lists one line where the merchant lists the fare.
 *            Two issuers describing the same amount at the same merchant
 *            within minutes are two views of one payment. Two documents
 *            of ONE issuer at the same minute could be two purchases, so
 *            they still need (i); an unknown issuer on either side (a
 *            photo, an upload without an envelope) never counts.
 *      Exactly one strong candidate: attach to it. More than one: insert,
 *      `uncertain`, flagged ("several candidates match").
 *
 *      An identifier alone never attaches. Letting a match outweigh a
 *      conflict, at any total, loses money both ways. An order number is
 *      shared by every partial refund and split shipment of the order, and
 *      a subscription's id by every month of it, so the second refund, the
 *      second charge or next month's invoice would be filed as evidence for
 *      the first and never booked. A different total, a different card, or
 *      a key that disagrees (a second invoice or approval code on the same
 *      order) is what tells those apart, so each one blocks the attach and
 *      leaves the record to rule 3 or 4: inserted, and flagged when a
 *      person must look. This is reconcile's own line (`scorePair` in
 *      `src/reconcile/dedup.ts` folds only equal totals, and a conflicting
 *      key or card sends a pair to review). The one exception is (ii): a
 *      key one character off, when the card, the minute, the total, every
 *      line total and two other keys agree, is a misreading of one
 *      checkout, not a second money event. A second real charge at the
 *      same minute carries its own approval code or payment id, which is
 *      why one of the matching keys must be such a per-charge key: two
 *      refunds or two halves of a split check share the order and invoice
 *      numbers, and their per-charge sequence numbers are often one
 *      character apart. So two conflicting keys, a difference of two
 *      characters or of length, a value shorter than `MISREAD_MIN_LENGTH`,
 *      a missing hard tuple, fewer than two other matching keys (or one
 *      value counted under two keys), no matching per-charge key, or a
 *      card conflict still block. `src/reconcile/` is not changed: it is shared with the
 *      legacy writer production runs.
 *   3. EVERY REMAINING CANDIDATE HAS AN IDENTIFIER CONFLICT: insert,
 *      `distinct`, naming them.
 *   4. OTHERWISE: insert, `uncertain`, `flagged_for_review` (the legacy
 *      branch 4). A flagged pair is recoverable; a wrong attach loses a
 *      purchase.
 *
 * Applier 1.1 added rule 2(iii) (#291). Not in it, each a measured `APPLIER_VERSION` bump later: a
 * "different time of day means distinct" rule, brand matching by name or
 * domain, category reuse.
 */
import type { ValidationWarning } from "../contract/validate.js";
import type { ExtractionV1, Flow } from "../contract/v1.js";
import {
  IDENTIFIER_KEYS,
  cardLast4,
  compareIdentifiers,
  flowsDisagree,
  type DedupSide,
  type IdentifierKey,
} from "../../reconcile/dedup.js";
import { APPLIER_VERSION } from "./version.js";

/** How a candidate was found (docs/server-writer.md, "Candidates"). */
export type CandidateSource = "amount" | "identifier" | "phash";

/** One live transaction near the record, as `candidates.ts` reads it. */
export interface ApplyCandidate extends DedupSide {
  occurred_at: string | null;
  /** The email senders (`documents.source_meta.sender`) of its live
   *  documents; empty when none is an email. */
  senders: string[];
  /** `merchants.brand_id` of the candidate's merchant row. */
  merchant_brand_id: string | null;
  /** `metadata.merchant.canonical_name`. */
  merchant_canonical_name: string | null;
  /** `directionLateral`: the class of its P&L legs and their signed total
   *  in base minor units. */
  pl_class: string;
  total: number;
  /** The same signed P&L sum in native minor units of the record's
   *  currency, or null when it has no P&L leg in that currency. */
  native_total: number | null;
  /** `line_total_minor` of its live line items. */
  item_totals: number[];
  matched_on: CandidateSource[];
  /** Days between its `occurred_on` and the record's. */
  date_distance: number;
}

export interface DroppedCandidate {
  id: string;
  why: "direction" | "direction_unknown" | "zero_total_amount_only";
  /** The candidate's direction, when it could be read. */
  flow: Flow | null;
}

export interface CandidateVerdict {
  id: string;
  sameMerchant: "brand_id" | "payee" | "canonical_name" | null;
  identifierMatches: string[];
  identifierConflicts: IdentifierKey[];
  /** Its P&L total in the record's currency equals the record's total. */
  sameTotal: boolean;
  /** Both sides carry a card last-4, and they differ. */
  cardConflict: boolean;
  hardTuple: boolean;
  /** Rule 2(iii): another email issuer, same total and time (#291). */
  issuerPair: boolean;
  /** The one conflicting key rule 2(ii) reads as a misreading, or null. */
  misreadKey: IdentifierKey | null;
  strong: boolean;
}

/** `metadata.near_dup_check` as the applier writes it (docs/server-writer.md,
 *  "What reconcile and the review queue read"). Without a candidate
 *  (`flagForReview` on a row nothing resembles) the list is empty and
 *  `candidate_transaction_id` absent. */
export interface NearDupCheck {
  candidate_transaction_id?: string;
  candidate_transaction_ids: string[];
  verdict: "distinct" | "uncertain";
  flagged_for_review: boolean;
  reason: string;
  decided_by: "applier";
  applier_version: string;
}

interface DecisionBase {
  applierVersion: string;
  /** Candidates that passed the gate, nearest first, with what was found. */
  considered: CandidateVerdict[];
  dropped: DroppedCandidate[];
  reason: string;
  warnings: ValidationWarning[];
}

export type ApplyDecision =
  | (DecisionBase & {
      action: "attach";
      targetId: string;
      tiebreaker: "identifier" | "hard_tuple" | "hard_tuple_misread" | "issuer_pair";
      /** Why the TARGET must be flagged for review (rule 2(ii)), or null. */
      reviewFlag: string | null;
    })
  | (DecisionBase & {
      action: "insert";
      /** `none` when no candidate was left to compare. */
      verdict: "none" | "distinct" | "uncertain";
      flaggedForReview: boolean;
      refundOf: string | null;
      /** What goes in `metadata.near_dup_check`, or null. */
      nearDupCheck: NearDupCheck | null;
    });

/**
 * The duplicate check with a review flag added for a reason that is not
 * about duplicates (a mixed tender, `project.ts`; a date booked as printed
 * or a repair that moved the date or money, `review.ts`). `flagged_for_review` is
 * what the review queue lists (`GET /v1/transactions?flagged=near_dup`)
 * and what its dismiss clears, so a row a person must look at for any
 * reason carries it there. A check that already exists keeps its verdict
 * and candidates (reconcile reads those, and a flag says nothing about
 * them) and gains the reason in front of its own: a reader that shows
 * only the start of the reason (the review queue's card cuts it short,
 * after a sentence of its own about duplicates) still shows this one.
 * With no check, the flag names no candidate, so reconcile finds no
 * verdict about any pair in it.
 */
export function flagForReview(check: NearDupCheck | null, reason: string): NearDupCheck {
  if (check) return { ...check, flagged_for_review: true, reason: `${reason}; ${check.reason}` };
  return {
    candidate_transaction_ids: [],
    verdict: "uncertain",
    flagged_for_review: true,
    reason,
    decided_by: "applier",
    applier_version: APPLIER_VERSION,
  };
}

/**
 * `flagForReview` on the check a transaction already carries: the attach
 * target of rule 2(ii). The stored check may be this applier's, the legacy
 * agent's (any shape) or none; its other keys are kept, and its reason,
 * when it has one, follows the new one. An `uncertain` verdict a person
 * dismissed (`flagged_for_review` false, `reviewed_at` set) is what
 * reconcile reads as `distinct` (`verdictAbout`); raising the flag again
 * would turn it back into `uncertain` and let reconcile propose the pair
 * the person ruled out, so the verdict is written as `distinct`.
 */
export function flagStoredForReview(stored: unknown, reason: string): Record<string, unknown> {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return { ...flagForReview(null, reason) };
  const s = stored as Record<string, unknown>;
  const prior = typeof s.reason === "string" && s.reason !== "" ? `; ${s.reason}` : "";
  const dismissed = s.verdict === "uncertain" && s.flagged_for_review === false && typeof s.reviewed_at === "string";
  return { ...s, ...(dismissed ? { verdict: "distinct" } : {}), flagged_for_review: true, reason: `${reason}${prior}` };
}

/** Identifier values shorter than this match only under the same key. */
export const CROSS_KEY_MIN_LENGTH = 6;

/** Rule 2(ii): same-key matches, besides the misread key, it needs, with
 *  this many different values. */
export const MISREAD_OTHER_KEYS_MIN = 2;

/** Rule 2(ii): the misread key's values have at least this many
 *  characters. One character of a short id is most of its identity. */
export const MISREAD_MIN_LENGTH = 4;

/** Keys a second charge carries a value of its own for: rule 2(ii) needs
 *  one of them among the matching keys. An order, invoice or confirmation
 *  number is shared by every charge, refund and shipment of the order. */
export const PER_CHARGE_KEYS: readonly IdentifierKey[] = ["payment_id", "approval_code"];

/** Whether two identifier values, trimmed as `compareIdentifiers` trims
 *  them, have the same length in characters and differ in exactly one. */
export function differsByOneCharacter(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = [...(a ?? "").trim()];
  const y = [...(b ?? "").trim()];
  if (x.length === 0 || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) diff += 1;
  return diff === 1;
}

/** Case, width and spacing folded: how payees and merchant names compare. */
export function normaliseName(s: string | null | undefined): string | null {
  if (typeof s !== "string") return null;
  const n = s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return n === "" ? null : n;
}

/** The direction a candidate's own metadata or legs give it. */
export function candidateFlow(c: Pick<ApplyCandidate, "flow" | "pl_class" | "total">): Flow | null {
  const f = typeof c.flow === "string" ? c.flow.trim() : "";
  if (f === "purchase" || f === "refund" || f === "income") return f;
  if (c.pl_class === "income") return "income";
  if (c.pl_class === "expense") return c.total < 0 ? "refund" : "purchase";
  return null;
}

function recordSide(record: ExtractionV1): DedupSide {
  return {
    id: "",
    occurred_on: record.facts!.occurred_on,
    payee: record.facts!.payee,
    merchant_id: null,
    status: "posted",
    payment: null,
    card_last4: record.payment.card_last4 ?? null,
    flow: record.facts!.flow,
    refund_of: null,
    near_dup_check: null,
    identifiers: record.identifiers,
  };
}

/** Identifier matches between the record and a candidate: `key` for the
 *  same key, `key~other` for the same long value under different keys. */
function identifierMatches(rec: DedupSide, c: DedupSide): { matches: string[]; conflicts: IdentifierKey[] } {
  const { matches, conflicts } = compareIdentifiers(rec, c);
  const out: string[] = [...matches];
  for (const a of IDENTIFIER_KEYS) {
    const av = rec.identifiers[a]?.trim();
    if (!av || av.length < CROSS_KEY_MIN_LENGTH) continue;
    for (const b of IDENTIFIER_KEYS) {
      if (a === b) continue;
      if (c.identifiers[b]?.trim() === av) out.push(`${a}~${b}`);
    }
  }
  return { matches: out, conflicts };
}

/**
 * Rule 2(ii)'s identifier evidence: the conflicting `key`'s two values are
 * at least `MISREAD_MIN_LENGTH` characters and one character apart, and the
 * keys matching under the same key carry at least `MISREAD_OTHER_KEYS_MIN`
 * different values (one printed value filed under two keys is one piece
 * of evidence), one of them under a per-charge key.
 */
function misreadEvidence(rec: DedupSide, c: DedupSide, key: IdentifierKey, matches: readonly string[]): boolean {
  const value = rec.identifiers[key]?.trim() ?? "";
  if ([...value].length < MISREAD_MIN_LENGTH || !differsByOneCharacter(value, c.identifiers[key])) return false;
  const same = matches.filter((m): m is IdentifierKey => !m.includes("~"));
  const values = new Set(same.map((k) => rec.identifiers[k]?.trim()));
  return values.size >= MISREAD_OTHER_KEYS_MIN && same.some((k) => PER_CHARGE_KEYS.includes(k));
}

/** Rule 2(iii): how far apart the two documents' times may be. A
 *  processor stamps the second it charged; the merchant often prints only
 *  the minute, and the charge can land in the next one. */
export const ISSUER_PAIR_MAX_MINUTES = 3;

/**
 * Who issued an email, for rule 2(iii): the sender address's domain cut
 * to its last two labels (`"Uber Receipts" <noreply@mail.uber.com>` →
 * `uber.com`), lower-cased; null without an address. Coarse on purpose:
 * cutting too much (two `co.uk` senders) only makes two issuers look like
 * one, which withholds the attach, never grants it.
 */
export function emailIssuer(sender: string | null | undefined): string | null {
  if (!sender) return null;
  const m = sender.match(/@([A-Za-z0-9.-]+)/g);
  if (!m) return null;
  const host = m[m.length - 1]!.slice(1).toLowerCase().replace(/\.+$/, "");
  const labels = host.split(".").filter((l) => l !== "");
  if (labels.length < 2) return null;
  return labels.slice(-2).join(".");
}

/** Whether two instants are at most `minutes` apart. */
function withinMinutes(a: string, b: string, minutes: number): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
  return Math.abs(ta - tb) <= minutes * 60_000;
}

/** Whether two instants are the same to the minute. */
function sameMinute(a: string, b: string): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
  return Math.floor(ta / 60_000) === Math.floor(tb / 60_000);
}

function sameMultiset(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  return x.every((v, i) => v === y[i]);
}

function judge(record: ExtractionV1, rec: DedupSide, c: ApplyCandidate, issuer: string | null): CandidateVerdict {
  const merchant = record.merchant!;
  const facts = record.facts!;
  let sameMerchant: CandidateVerdict["sameMerchant"] = null;
  if (c.merchant_brand_id !== null && c.merchant_brand_id === merchant.brand_id) sameMerchant = "brand_id";
  else if (normaliseName(facts.payee) !== null && normaliseName(facts.payee) === normaliseName(c.payee)) sameMerchant = "payee";
  else if (
    normaliseName(merchant.canonical_name) !== null &&
    normaliseName(merchant.canonical_name) === normaliseName(c.merchant_canonical_name)
  ) {
    sameMerchant = "canonical_name";
  }

  const ids = identifierMatches(rec, c);
  const noConflict = ids.conflicts.length === 0;

  const recCard = cardLast4(rec);
  const candCard = cardLast4(c);
  const cardConflict = recCard !== null && candCard !== null && recCard !== candCard;
  const sameTotal = c.native_total !== null && c.native_total === facts.total_minor;
  const recItems = record.items.map((it) => it.line_total_minor);
  const hardTuple =
    recCard !== null &&
    recCard === candCard &&
    facts.occurred_at != null &&
    c.occurred_at !== null &&
    sameMinute(facts.occurred_at, c.occurred_at) &&
    sameTotal &&
    recItems.length > 0 &&
    c.item_totals.length > 0 &&
    sameMultiset(recItems, c.item_totals);
  const identifierTiebreak = ids.matches.length > 0 && sameTotal && !cardConflict;

  // Rule 2(iii): another issuer's document of the same payment (#291).
  const candIssuers = c.senders.map(emailIssuer);
  const issuerPair =
    issuer !== null &&
    candIssuers.length > 0 &&
    candIssuers.every((i) => i !== null && i !== issuer) &&
    sameTotal &&
    !cardConflict &&
    facts.occurred_at != null &&
    c.occurred_at !== null &&
    withinMinutes(facts.occurred_at, c.occurred_at, ISSUER_PAIR_MAX_MINUTES);

  // Rule 2(ii): one key one character off, everything else agreeing.
  const only = ids.conflicts.length === 1 ? ids.conflicts[0]! : null;
  const misreadKey = only !== null && hardTuple && !cardConflict && misreadEvidence(rec, c, only, ids.matches) ? only : null;

  return {
    id: c.id,
    sameMerchant,
    identifierMatches: ids.matches,
    identifierConflicts: ids.conflicts,
    sameTotal,
    cardConflict,
    hardTuple,
    issuerPair,
    misreadKey,
    strong:
      sameMerchant !== null && ((noConflict && (identifierTiebreak || hardTuple || issuerPair)) || misreadKey !== null),
  };
}

const hasConflict = (v: CandidateVerdict) => v.identifierConflicts.length > 0 && v.identifierMatches.length === 0;

/**
 * The decision for one valid receipt record. Candidates are expected
 * nearest first (`candidates.ts` orders them); the decision does not
 * depend on their order except for which id
 * `near_dup_check.candidate_transaction_id` names first.
 */
export function decide(
  record: ExtractionV1,
  candidates: readonly ApplyCandidate[],
  /** The email sender of the record's own document, or null (rule 2(iii)). */
  sender: string | null = null,
): ApplyDecision {
  if (!record.facts || !record.merchant) {
    throw new Error("decide: only a receipt record has a duplicate decision");
  }
  const flow = record.facts.flow;
  const rec = recordSide(record);
  const warnings: ValidationWarning[] = [];
  const base = { applierVersion: APPLIER_VERSION, warnings };

  // 0. Direction gate.
  const kept: ApplyCandidate[] = [];
  const dropped: DroppedCandidate[] = [];
  const droppedRows: ApplyCandidate[] = [];
  for (const c of candidates) {
    const cFlow = candidateFlow(c);
    if (record.facts.total_minor === 0 && c.matched_on.every((m) => m === "amount")) {
      dropped.push({ id: c.id, why: "zero_total_amount_only", flow: cFlow });
      continue;
    }
    if (cFlow === null) {
      dropped.push({ id: c.id, why: "direction_unknown", flow: null });
      droppedRows.push(c);
      continue;
    }
    if (cFlow !== flow || flowsDisagree({ id: "", flow, refund_of: null }, c, { plClass: c.pl_class, total: c.total })) {
      dropped.push({ id: c.id, why: "direction", flow: cFlow });
      droppedRows.push(c);
      continue;
    }
    kept.push(c);
  }

  let refundOf: string | null = null;
  if (flow === "refund") {
    const purchases = droppedRows.filter(
      (c) => candidateFlow(c) === "purchase" && identifierMatches(rec, c).matches.length > 0,
    );
    if (purchases.length === 1) refundOf = purchases[0]!.id;
    else if (purchases.length > 1) {
      warnings.push({
        rule: "refund_of_dropped",
        path: "facts.flow",
        message: `${purchases.length} purchases share an identifier with this refund; refund_of was left out`,
      });
    }
  }

  const nearDup = (
    ids: string[],
    verdict: NearDupCheck["verdict"],
    flagged: boolean,
    reason: string,
  ): NearDupCheck => ({
    candidate_transaction_id: ids[0]!,
    candidate_transaction_ids: ids,
    verdict,
    flagged_for_review: flagged,
    reason,
    decided_by: "applier",
    applier_version: APPLIER_VERSION,
  });

  // 1. No candidate left.
  if (kept.length === 0) {
    const phash = droppedRows.filter((c) => c.matched_on.includes("phash")).map((c) => c.id);
    const reason =
      phash.length > 0
        ? "perceptually similar documents belong to transactions that moved money the other way"
        : "no live transaction matches by amount, identifier or image";
    return {
      ...base,
      action: "insert",
      verdict: "none",
      flaggedForReview: false,
      refundOf,
      considered: [],
      dropped,
      reason,
      nearDupCheck: phash.length > 0 ? nearDup(phash, "distinct", false, reason) : null,
    };
  }

  const issuer = emailIssuer(sender);
  const verdicts = kept.map((c) => judge(record, rec, c, issuer));
  const ids = verdicts.map((v) => v.id);
  const strong = verdicts.filter((v) => v.strong);

  // 2. Strong match.
  if (strong.length === 1) {
    const v = strong[0]!;
    const tuple = "card last-4, time to the minute, total and line totals all equal";
    if (v.misreadKey !== null) {
      const others = v.identifierMatches.filter((m) => !m.includes("~"));
      return {
        ...base,
        action: "attach",
        targetId: v.id,
        tiebreaker: "hard_tuple_misread",
        reviewFlag:
          `a document was attached although ${v.misreadKey} differs by one character: ${tuple}, and ` +
          `${others.join(", ")} match. Either one checkout was read twice and one reading of ${v.misreadKey} is wrong, ` +
          `or these are two charges and the attached document's must be booked`,
        considered: verdicts,
        dropped,
        reason: `same merchant (${v.sameMerchant}), ${tuple}, ${others.join(", ")} match, and ${v.misreadKey} differs by one character`,
      };
    }
    const tiebreaker =
      v.identifierMatches.length > 0 && v.sameTotal && !v.cardConflict ? "identifier" : v.hardTuple ? "hard_tuple" : "issuer_pair";
    const evidence =
      tiebreaker === "identifier"
        ? `identifier match (${v.identifierMatches.join(", ")})`
        : tiebreaker === "hard_tuple"
          ? tuple
          : `a document from another issuer (${issuer}) with the same total within ${ISSUER_PAIR_MAX_MINUTES} minutes`;
    return {
      ...base,
      action: "attach",
      targetId: v.id,
      tiebreaker,
      reviewFlag: null,
      considered: verdicts,
      dropped,
      reason: `same merchant (${v.sameMerchant}) and ${evidence}`,
    };
  }
  if (strong.length > 1) {
    const reason = "several candidates match";
    return {
      ...base,
      action: "insert",
      verdict: "uncertain",
      flaggedForReview: true,
      refundOf,
      considered: verdicts,
      dropped,
      reason,
      // Every candidate compared is named, as in rule 4: reconcile reads
      // an open `uncertain` naming a pair as "a person must look".
      nearDupCheck: nearDup(ids, "uncertain", true, reason),
    };
  }

  // 3. Every remaining candidate has an identifier conflict.
  if (verdicts.every(hasConflict)) {
    const keys = [...new Set(verdicts.flatMap((v) => v.identifierConflicts))];
    const reason = `printed identifiers differ from every candidate (${keys.join(", ")})`;
    return {
      ...base,
      action: "insert",
      verdict: "distinct",
      flaggedForReview: false,
      refundOf,
      considered: verdicts,
      dropped,
      reason,
      nearDupCheck: nearDup(ids, "distinct", false, reason),
    };
  }

  // 4. Otherwise. An identifier that matches where the total, the card or
  // another key does not is said so: it is the partial refund, the split
  // charge or the next invoice of one order, which a person tells apart.
  const blocked = verdicts.find(
    (v) => v.sameMerchant !== null && v.identifierMatches.length > 0 && (!v.sameTotal || v.cardConflict || v.identifierConflicts.length > 0),
  );
  const differing = blocked
    ? [...(!blocked.sameTotal ? ["the total"] : []), ...(blocked.cardConflict ? ["the card"] : []), ...blocked.identifierConflicts]
    : [];
  const reason = blocked
    ? `an identifier matches (${blocked.identifierMatches.join(", ")}) but ${differing.join(", ")} ${differing.length === 1 ? "differs" : "differ"}`
    : "a candidate matches without a strong tiebreaker";
  return {
    ...base,
    action: "insert",
    verdict: "uncertain",
    flaggedForReview: true,
    refundOf,
    considered: verdicts,
    dropped,
    reason,
    nearDupCheck: nearDup(ids, "uncertain", true, reason),
  };
}
