import assert from "node:assert/strict";
import test from "node:test";
import { docNumberQuery, findExisting, sampleDocNumbers } from "../nimbusstack/full-load/check-existing.mjs";

const workbook = {
  "11_Invoices": [
    ["ExternalId", "DocNumber"],
    ["INV-1", "INV-10001"],
    ["INV-2", "INV-10002"],
    ["INV-3", ""],
  ],
  "17_Bills": [["ExternalId", "DocNumber"], ["BILL-1", "BILL-20001"]],
};

const lookups = (samples) => samples.map((sample) => [sample.entity, sample.docNumbers]);

test("records the ID map already holds are not looked up", () => {
  const samples = sampleDocNumbers(workbook, { "INV-1": { qbo_id: "5" } });
  assert.deepEqual(lookups(samples), [["Invoice", ["INV-10002"]], ["Bill", ["BILL-20001"]]]);
});

// The Basic path asks before it clears local state, when a stale ID map
// would otherwise hide exactly the records it is looking for.
test("ignoring the ID map looks every numbered record up", () => {
  const samples = sampleDocNumbers(workbook, { "INV-1": { qbo_id: "5" } }, { ignoreIdMap: true });
  assert.deepEqual(lookups(samples), [["Invoice", ["INV-10001", "INV-10002"]], ["Bill", ["BILL-20001"]]]);
});

test("each sample is capped, and a type with nothing to look up is left out", () => {
  assert.deepEqual(lookups(sampleDocNumbers(workbook, {}, { size: 1 })), [["Invoice", ["INV-10001"]], ["Bill", ["BILL-20001"]]]);
  const allMapped = { "INV-1": {}, "INV-2": {}, "BILL-1": {} };
  assert.deepEqual(sampleDocNumbers(workbook, allMapped), []);
});

test("DocNumbers are quoted, with quotes inside them escaped", () => {
  assert.equal(
    docNumberQuery("Invoice", ["INV-1", "O'Neil"]),
    "select * from Invoice where DocNumber in ('INV-1', 'O\\'Neil') maxresults 2"
  );
});

test("a failed lookup is reported without failing the others", async () => {
  const qb = {
    async query(q) {
      if (q.includes("from Bill")) throw new Error("QBO HTTP 400: QueryParserError");
      return { QueryResponse: { Invoice: [{ Id: "145", DocNumber: "INV-10002" }] } };
    },
  };
  const results = await findExisting(qb, sampleDocNumbers(workbook, {}));
  assert.deepEqual(results[0].found, [{ docNumber: "INV-10002", id: "145" }]);
  assert.match(results[1].error, /QueryParserError/);
});
