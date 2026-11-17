import assert from "node:assert/strict";
import test from "node:test";
import { withBackoff, withRequestId } from "../nimbusstack/full-load/rate-limiter.mjs";

// Zero delay: these tests are about which failures are re-sent, not timing.
const NO_WAIT = { retries: 3, baseDelayMs: 0 };

function failing(times, error) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    fn: async () => {
      calls++;
      if (calls <= times) throw error;
      return "ok";
    },
  };
}

const status = (code) => Object.assign(new Error(`QBO HTTP ${code}`), { statusCode: code });
const connection = (code) => Object.assign(new Error(code), { code });

test("a throttled write is re-sent", async () => {
  const attempt = failing(2, status(429));
  assert.equal(await withBackoff(attempt.fn, { ...NO_WAIT, idempotent: false }), "ok");
  assert.equal(attempt.calls, 3);
});

// The bug this exists to prevent: a batch of payments that QBO committed
// before the response was lost, re-sent, and created a second time.
test("a write whose outcome is unknown is never re-sent", async () => {
  for (const error of [status(500), status(502), status(503), status(504), connection("ECONNRESET"), connection("ETIMEDOUT")]) {
    const attempt = failing(1, error);
    await assert.rejects(
      () => withBackoff(attempt.fn, { ...NO_WAIT, idempotent: false }),
      (thrown) => thrown.ambiguousWrite === true
    );
    assert.equal(attempt.calls, 1, `${error.statusCode ?? error.code} must not be re-sent`);
  }
});

test("a read repeats the same failures, since repeating it cannot create anything", async () => {
  const attempt = failing(2, status(503));
  assert.equal(await withBackoff(attempt.fn, NO_WAIT), "ok");
  assert.equal(attempt.calls, 3);
});

test("a rejection QBO explains is not retried at all", async () => {
  const attempt = failing(1, status(400));
  await assert.rejects(() => withBackoff(attempt.fn, NO_WAIT));
  assert.equal(attempt.calls, 1);
});

test("an ambiguous read still gives up once its retries are spent", async () => {
  const attempt = failing(99, status(504));
  await assert.rejects(() => withBackoff(attempt.fn, { retries: 2, baseDelayMs: 0 }));
  assert.equal(attempt.calls, 3);
  assert.equal(attempt.ambiguousWrite, undefined);
});

// A 429 is NOT proof QBO left the write alone: a live load had a throttled
// 30-bill-payment chunk created twice. The re-send is safe only because it
// carries the first attempt's requestid, which QBO answers by replaying.
test("every re-send of one write carries the same requestid", async () => {
  const seen = [];
  let calls = 0;
  const result = await withRequestId(async (requestId) => {
    seen.push(requestId);
    if (++calls <= 2) throw status(429);
    return "ok";
  }, NO_WAIT);
  assert.equal(result, "ok");
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen).size, 1);
  assert.match(seen[0], /^[0-9a-f-]{36}$/);
});

// A record QBO rejected is a new write when it is posted again. Under the old
// requestid QBO would hand back the old rejection.
test("separate writes get separate requestids", async () => {
  const ids = [];
  await withRequestId(async (id) => ids.push(id), NO_WAIT);
  await withRequestId(async (id) => ids.push(id), NO_WAIT);
  assert.notEqual(ids[0], ids[1]);
});

test("a requestid does not make an ambiguous write retryable", async () => {
  const attempt = failing(1, status(503));
  await assert.rejects(
    () => withRequestId(() => attempt.fn(), NO_WAIT),
    (thrown) => thrown.ambiguousWrite === true
  );
  assert.equal(attempt.calls, 1);
});

test("each retry is reported before it is sent", async () => {
  const retries = [];
  const attempt = failing(2, status(429));
  await withBackoff(attempt.fn, { ...NO_WAIT, idempotent: false, onRetry: (r) => retries.push(r) });
  assert.deepEqual(retries.map((r) => [r.attempt, r.error.statusCode]), [[1, 429], [2, 429]]);
});
