import assert from "node:assert/strict";
import test from "node:test";
import { queryAll } from "../nimbusstack/full-load/qbo-query.mjs";

// Fake QBO that honours startposition/maxresults the way the real API does.
function fakeQbo(entity, total) {
  const queries = [];
  const records = Array.from({ length: total }, (_, i) => ({ Id: String(i + 1) }));
  return {
    queries,
    async query(text) {
      queries.push(text);
      const start = Number(/startposition (\d+)/.exec(text)[1]);
      const max = Number(/maxresults (\d+)/.exec(text)[1]);
      return { QueryResponse: { [entity]: records.slice(start - 1, start - 1 + max) } };
    },
  };
}

// The regression: a single unpaged `maxresults 1000` saw only the first 1000
// of 5000 customers, so 4000 were invisible to existing-record matching.
test("every page is fetched for a collection larger than one page", async () => {
  const qb = fakeQbo("Customer", 5000);
  const all = await queryAll(qb, "Customer");
  assert.equal(all.length, 5000);
  assert.equal(all[4999].Id, "5000");
  // 5000 divides evenly into pages of 1000, so the fifth page comes back
  // full and a sixth confirms the end of the collection.
  assert.equal(qb.queries.length, 6);
  assert.match(qb.queries[0], /startposition 1 maxresults 1000/);
  assert.match(qb.queries[4], /startposition 4001 maxresults 1000/);
  assert.match(qb.queries[5], /startposition 5001 maxresults 1000/);
});

test("a short first page ends the walk in one request", async () => {
  const qb = fakeQbo("Term", 12);
  const all = await queryAll(qb, "Term");
  assert.equal(all.length, 12);
  assert.equal(qb.queries.length, 1);
});

test("an exactly-full final page is confirmed with one extra request", async () => {
  const qb = fakeQbo("Invoice", 2000);
  const all = await queryAll(qb, "Invoice", { pageSize: 1000 });
  assert.equal(all.length, 2000);
  assert.equal(qb.queries.length, 3);
});

test("an empty collection yields no records and no error", async () => {
  const qb = fakeQbo("Department", 0);
  assert.deepEqual(await queryAll(qb, "Department"), []);
});

test("a where clause is passed through ahead of the paging clauses", async () => {
  const qb = fakeQbo("Invoice", 5);
  await queryAll(qb, "Invoice", { where: "Balance > '0'" });
  assert.match(qb.queries[0], /select \* from Invoice where Balance > '0' startposition 1/);
});
