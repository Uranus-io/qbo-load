// Foreign vendors created manually can avoid a company's broken CurrencyRef
// create path. Matching them is not enough: the normal load skips mapped rows,
// leaving their contact details and terms empty. Fill those fields at the vendor
// step, after terms exist, without sending currency, name or balance updates.
import { buildVendor } from "./batch-builders.mjs";
import { createResolver } from "./resolve-refs.mjs";

const normalizedName = (value) => String(value || "").trim().toLocaleLowerCase("en-US");

// Compare only fields supplied by the workbook. QBO adds metadata and address
// IDs; those must not turn every subsequent load into another write.
function differingFields(wanted, held, prefix = "") {
  return Object.entries(wanted).flatMap(([key, value]) => {
    const field = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") return differingFields(value, held?.[key], field);
    const actual = held?.[key];
    const matches = field === "PrimaryEmailAddr.Address"
      ? normalizedName(value) === normalizedName(actual)
      : value === actual;
    return matches ? [] : [field];
  });
}

function assertIdentity(record, row, qboId) {
  if (!record || String(record.Id) !== qboId) throw new Error(`Vendor ${qboId} was not returned by QBO`);
  if (normalizedName(record.DisplayName) !== normalizedName(row.DisplayName)) {
    throw new Error(`Vendor ${qboId} no longer matches DisplayName ${JSON.stringify(row.DisplayName)}`);
  }
  if (record.Active === false) throw new Error(`Vendor ${qboId} is inactive`);
  const expected = String(row.CurrencyRef).trim();
  if (record.CurrencyRef?.value !== expected) {
    throw new Error(`Vendor ${qboId}: expected currency ${expected}, QBO holds ${record.CurrencyRef?.value || "none"}`);
  }
}

export async function syncMatchedForeignVendors(qb, rows, idMap, features, {
  ctx,
  post = (resource, body) => qb.post(resource, body),
  dryRun = false,
  log = () => {},
} = {}) {
  const result = { updated: [], unchanged: [], planned: [], failed: [] };
  if (!features.multiCurrency) return result;
  const resolve = createResolver(idMap);
  const candidates = rows.filter((row) => {
    const currency = String(row.CurrencyRef || "").trim();
    const mapped = idMap[row.ExternalId];
    return currency && currency !== features.homeCurrency && mapped?.qbo_id &&
      mapped.type === "Vendor" && mapped.note === "matched existing Vendor by exact name";
  });

  for (const row of candidates) {
    const qboId = String(idMap[row.ExternalId].qbo_id);
    try {
      const vendor1099 = String(row.Vendor1099 ?? "").trim();
      const built = buildVendor({ ...row, Vendor1099: vendor1099 }, resolve, undefined, { ...ctx, features });
      // An explicit allowlist keeps future create-only fields out of updates.
      const details = Object.fromEntries([
        "CompanyName", "PrimaryEmailAddr", "PrimaryPhone", "BillAddr", "TermRef", "Vendor1099", "Notes",
      ].filter((key) => built[key] !== undefined && (key !== "Vendor1099" || vendor1099 !== ""))
        .map((key) => [key, built[key]]));
      // Blank source fields do not erase details already entered in QBO.
      const wanted = JSON.parse(JSON.stringify(details, (_key, value) => value === "" ? undefined : value));
      if (dryRun) {
        result.planned.push(row.ExternalId);
        log(`[vendors] would sync workbook details for ${row.DisplayName} (${row.ExternalId})`);
        continue;
      }
      if (!/^\d+$/.test(qboId)) throw new Error(`Invalid QBO vendor Id ${JSON.stringify(qboId)}`);
      const read = async () => {
        const response = await qb.query(`select * from Vendor where Id = '${qboId}'`);
        return response?.QueryResponse?.Vendor?.find((vendor) => String(vendor.Id) === qboId);
      };
      const existing = await read();
      assertIdentity(existing, row, qboId);
      if (differingFields(wanted, existing).length === 0) {
        result.unchanged.push(row.ExternalId);
        continue;
      }
      if (existing.SyncToken === undefined || existing.SyncToken === null) {
        throw new Error(`Vendor ${qboId} has no SyncToken`);
      }
      const body = { ...wanted, Id: qboId, SyncToken: String(existing.SyncToken), sparse: true };
      if (body.BillAddr && existing.BillAddr) {
        const address = Object.fromEntries([
          "Id", "Line1", "Line2", "Line3", "Line4", "Line5", "City", "CountrySubDivisionCode", "Country", "PostalCode",
        ].filter((key) => existing.BillAddr[key] !== undefined).map((key) => [key, existing.BillAddr[key]]));
        body.BillAddr = { ...address, ...body.BillAddr };
      }
      const response = await post("vendor", body);
      if (String(response?.Vendor?.Id) !== qboId) {
        const error = response?.Fault?.Error?.[0];
        throw new Error(error ? `${error.Message}: ${error.Detail || ""}` : `Update returned no Vendor ${qboId}`);
      }
      // Some affected companies return success while dropping fields. Verify
      // the stored vendor, including its original foreign currency, explicitly.
      const stored = await read();
      assertIdentity(stored, row, qboId);
      const missing = differingFields(wanted, stored);
      if (missing.length) throw new Error(`QBO did not retain workbook details: ${missing.join(", ")}`);
      result.updated.push(row.ExternalId);
      log(`[vendors] synced workbook details for ${row.DisplayName} (${row.ExternalId})`);
    } catch (error) {
      result.failed.push({ externalId: row.ExternalId, error: error.message });
    }
  }
  return result;
}
