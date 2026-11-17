import { randomUUID } from "node:crypto";

// Per the xlsx's own _ReadMe LOAD RULES: "~500 requests/min per realm, 10
// concurrent. Implement 429 retry with exponential backoff."
export function createLimiter({ maxConcurrent = 10, maxPerMinute = 500 } = {}) {
  let active = 0;
  const queue = [];
  const callTimestamps = [];

  function canRunNow() {
    const now = Date.now();
    while (callTimestamps.length && now - callTimestamps[0] > 60_000) callTimestamps.shift();
    return active < maxConcurrent && callTimestamps.length < maxPerMinute;
  }

  function pump() {
    while (queue.length && canRunNow()) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      callTimestamps.push(Date.now());
      fn().then(
        (v) => {
          active--;
          resolve(v);
          pump();
        },
        (e) => {
          active--;
          reject(e);
          pump();
        }
      );
    }
    if (queue.length) setTimeout(pump, 100);
  }

  return function run(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
  };
}

// Connection-level errors may have no HTTP statusCode; inspect e.code too.
// A failed response does not establish whether the server processed a write.
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "EAI_AGAIN"]);

// 429 ThrottleExceeded is the one failure retried for a write. It was once
// believed to be a definite rejection — refused at the gateway, before the
// company file saw it — and it is NOT, at least for the Batch API: a live
// load got a 429 for a 30-bill-payment chunk that QBO had already begun
// committing, re-sent it, and QBO created all 30 again. The copies could not
// apply (their bills were already paid), so QBO kept them as unapplied cash —
// 30 duplicates in one company, 60 in another.
//
// So a write is re-sent only under the same requestid (see withRequestId),
// which makes the re-send a replay of the first attempt rather than a second
// create.
const DEFINITE_REJECTION = 429;

// These do not. A 5xx or a dropped connection leaves it unknown whether QBO
// committed the write before the response was lost — the server may have
// created every record and then failed to say so.
const AMBIGUOUS_STATUSES = [500, 502, 503, 504];

// QBO reports its own server-side timeout as an HTTP 400 ValidationFault
// with code 10000, "Request Timed Out" / "Please wait and try again". It is
// a timeout, not a validation failure: seen on a full-table Customer read
// during existing-record matching, which then ended the whole load. Like a
// 5xx it says nothing about whether a write committed.
function isQboTimeout(error) {
  const faults = error?.responseBody?.Fault?.Error;
  return error?.statusCode === 400 && Array.isArray(faults) && faults.some((f) => String(f?.code) === "10000");
}

function classify(error) {
  const status = error?.statusCode;
  if (status === DEFINITE_REJECTION) return "rejected";
  if (AMBIGUOUS_STATUSES.includes(status) || RETRYABLE_CODES.has(error?.code) || isQboTimeout(error)) return "ambiguous";
  return "failed";
}

// `idempotent` decides what an ambiguous failure means. A read can always be
// repeated. A write cannot: re-sending a create whose outcome is unknown is
// how a load ends up with records QBO holds twice and the ID map knows once.
// Those duplicates survive per-record reconciliation — every copy is a valid
// record and the mapped one is correct — so the corruption is only visible by
// counting, long after the run. A write therefore stops at the ambiguity and
// hands it to the operator, flagged for verification, rather than guessing.
export async function withBackoff(fn, { retries = 5, baseDelayMs = 1000, idempotent = true, onRetry } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const kind = classify(e);
      if (kind === "ambiguous" && !idempotent) {
        e.ambiguousWrite = true;
        throw e;
      }
      if (kind === "failed" || attempt >= retries) throw e;
      const delay = baseDelayMs * 2 ** attempt + Math.random() * 250;
      onRetry?.({ attempt: attempt + 1, delayMs: Math.round(delay), error: e });
      await new Promise((r) => setTimeout(r, delay));
      attempt++;
    }
  }
}

// A create, retried under one requestid for its whole life.
//
// The id is minted once, before the first attempt, and every re-send carries
// the same one, so QBO treats a re-send as the same request and returns the
// first attempt's result. A NEW logical write — re-posting a record QBO
// rejected with a per-item Fault — must call this again and get a new id:
// under the old one QBO would faithfully replay the rejection.
export function withRequestId(send, options = {}) {
  const requestId = randomUUID();
  return withBackoff(() => send(requestId), { ...options, idempotent: false });
}
