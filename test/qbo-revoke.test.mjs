import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { revokeConnection } from "../nimbusstack/qbo-revoke.mjs";

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "qbo-revoke-"));
  const envPath = path.join(dir, ".env");
  writeFileSync(
    envPath,
    [
      "QUICKBOOKS_CLIENT_ID=test-client",
      "QUICKBOOKS_CLIENT_SECRET=test-secret",
      "QUICKBOOKS_REFRESH_TOKEN=test-refresh",
      "QUICKBOOKS_REALM_ID=test-realm",
      "QUICKBOOKS_ENVIRONMENT=sandbox",
      "PRESERVE_ME=yes",
      "",
    ].join("\n")
  );
  return envPath;
}

test("successful revocation clears connection fields and preserves other settings", async () => {
  const envPath = fixture();
  let request;
  const result = await revokeConnection({
    envPath,
    assumeYes: true,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response("", { status: 200 });
    },
  });

  assert.equal(result.revoked, true);
  assert.equal(request.url, "https://developer.api.intuit.com/v2/oauth2/tokens/revoke");
  assert.deepEqual(JSON.parse(request.options.body), { token: "test-refresh" });
  const saved = readFileSync(envPath, "utf8");
  assert.match(saved, /^QUICKBOOKS_REFRESH_TOKEN=$/m);
  assert.match(saved, /^QUICKBOOKS_REALM_ID=$/m);
  assert.match(saved, /^PRESERVE_ME=yes$/m);
});

test("failed revocation leaves local credentials untouched", async () => {
  const envPath = fixture();
  const before = readFileSync(envPath, "utf8");

  await assert.rejects(
    revokeConnection({
      envPath,
      assumeYes: true,
      fetchImpl: async () => new Response("invalid token", { status: 400 }),
    }),
    /revocation failed \(400\)/
  );
  assert.equal(readFileSync(envPath, "utf8"), before);
});
