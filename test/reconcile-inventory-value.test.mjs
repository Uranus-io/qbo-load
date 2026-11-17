// Inventory VALUE, not just quantity. A live load had QBO cost one invoice's
// 2 Rack Mount Kits at 3 units: COGS +92.00, Inventory Asset -92.00, and the
// item record still said the right quantity, so the quantity check passed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fifoValuation,
  inventoryValuationRows,
  reconcile,
} from "../nimbusstack/full-load/reconcile-postload.mjs";

const sheet = (header, ...rows) => [header, ...rows];

// 10 opening at 5.00, 5 bought at 6.00, 12 sold, 1 returned.
function workbook() {
  return {
    "04_Items": sheet(
      ["ExternalId", "Name", "Type", "QtyOnHand", "PurchaseCost", "InvStartDate"],
      ["ITEM-1", "Gateway", "Inventory", "10", "5", "2026-01-01"]
    ),
    "17_Bills": sheet(["ExternalId", "DocNumber", "TxnDate"], ["BILL-1", "BILL-1", "2026-01-05"]),
    "18_Bill_Lines": sheet(
      ["BillExternalId", "LineType", "ItemRef", "Qty", "UnitCost", "Amount"],
      ["BILL-1", "ItemBased", "ITEM-1", "5", "6", "30"]
    ),
    "11_Invoices": sheet(["ExternalId", "DocNumber", "TxnDate"], ["INV-1", "INV-1", "2026-01-10"]),
    "12_Invoice_Lines": sheet(["InvoiceExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["INV-1", "ITEM-1", "12", "20", "240"]),
    "13_CreditMemos": sheet(["ExternalId", "DocNumber", "TxnDate"], ["CM-1", "CM-1", "2026-01-20"]),
    "14_CreditMemo_Lines": sheet(["CreditMemoExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["CM-1", "ITEM-1", "1", "20", "20"]),
  };
}

const inventoryRows = () => [
  { ExternalId: "ITEM-1", Name: "Gateway", Type: "Inventory", QtyOnHand: "10", PurchaseCost: "5", InvStartDate: "2026-01-01" },
];

test("FIFO consumes the oldest layer first and restocks returns at the oldest cost held", () => {
  // Sold 10 at 5.00 and 2 at 6.00; 3 left at 6.00; the return adds 1 at 6.00.
  assert.deepEqual(fifoValuation(workbook(), inventoryRows()).get("ITEM-1"), { qty: 4, value: 24, oversold: 0 });
});

test("a purchase and a sale on the same day apply purchase first", () => {
  const wb = workbook();
  wb["11_Invoices"] = sheet(["ExternalId", "DocNumber", "TxnDate"], ["INV-1", "INV-1", "2026-01-05"]);
  wb["12_Invoice_Lines"] = sheet(["InvoiceExternalId", "ItemRef", "Qty", "UnitPrice", "Amount"], ["INV-1", "ITEM-1", "15", "20", "300"]);
  delete wb["13_CreditMemos"];
  delete wb["14_CreditMemo_Lines"];
  assert.deepEqual(fifoValuation(wb, inventoryRows()).get("ITEM-1"), { qty: 0, value: 0, oversold: 0 });
});

const idMap = { "ITEM-1": { qbo_id: "501", type: "Item" } };
const byType = (qtyOnHand) => new Map([["Item", new Map([["501", { Id: "501", Name: "Gateway", Type: "Inventory", QtyOnHand: qtyOnHand }]])]]);
const run = ({ qtyOnHand = 4, valuation }) =>
  reconcile({ wb: workbook(), idMap, byType: byType(qtyOnHand), capabilities: {}, inventoryValuation: valuation }).report;
const find = (report, name) => report.checks.find((check) => check.name === name);

test("stock valued at FIFO, with QBO agreeing with itself, passes", () => {
  const report = run({ valuation: new Map([["501", { qty: 4, value: 24 }]]) });
  assert.equal(find(report, "inventory value matches FIFO").pass, true);
  assert.equal(find(report, "QBO's item quantities agree with its valuation").pass, true);
});

// The live shape: the record holds the right quantity, the costed history
// has relieved one unit too many.
test("an invoice costed at one unit too many is caught by value, not by quantity", () => {
  const report = run({ valuation: new Map([["501", { qty: 3, value: 18 }]]) });
  assert.equal(find(report, "04_Items quantity on hand").pass, true);
  assert.deepEqual(find(report, "inventory value matches FIFO").samples, [
    "ITEM-1 (Gateway) valued 18.00 for 3 unit(s), FIFO expects 24.00 for 4 (-6.00)",
  ]);
  assert.deepEqual(find(report, "QBO's item quantities agree with its valuation").samples, [
    "ITEM-1 (Gateway): item record says 4 on hand, valuation report says 3",
  ]);
});

test("an item missing from the valuation report fails", () => {
  const report = run({ valuation: new Map() });
  assert.match(find(report, "inventory value matches FIFO").samples[0], /missing from QBO's inventory valuation report/);
});

test("offline callers that fetch no valuation report get no value checks", () => {
  const report = run({ valuation: undefined });
  assert.equal(find(report, "inventory value matches FIFO"), undefined);
  assert.equal(find(report, "04_Items quantity on hand").pass, true);
});

// The shape QBO's InventoryValuationSummary returns: the item Id on the first
// column, quantity and value found by ColKey, and a TOTAL row with no Id.
test("the valuation report is read by item Id and column key", () => {
  const col = (title, key) => ({ ColTitle: title, MetaData: key ? [{ Name: "ColKey", Value: key }] : undefined });
  const report = {
    Columns: { Column: [col(""), col("SKU", "Item/ItemSKU"), col("Qty", "Quantity"), col("Asset Value", "HomeAmount")] },
    Rows: { Row: [
      { ColData: [{ value: "Rack Mount Kit RMK-1", id: "50" }, { value: "" }, { value: "18.00" }, { value: "1656.00" }] },
      { group: "GrandTotal", ColData: [{ value: "TOTAL" }, { value: " " }, { value: "" }, { value: "1656.00" }] },
    ] },
  };
  assert.deepEqual([...inventoryValuationRows(report)], [["50", { name: "Rack Mount Kit RMK-1", qty: 18, value: 1656 }]]);
});
