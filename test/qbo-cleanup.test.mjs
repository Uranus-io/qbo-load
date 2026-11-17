import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { applyCleanup, findStateWriter, planCleanup } from "../nimbusstack/qbo-cleanup.mjs";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "qbo-cleanup-"));
  mkdirSync(path.join(root, "nimbusstack", "full-load"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(path.join(root, ".env"), [
    "# keep this comment",
    "QUICKBOOKS_CLIENT_ID=client",
    "QUICKBOOKS_CLIENT_SECRET=secret",
    "QUICKBOOKS_REFRESH_TOKEN=refresh",
    "QUICKBOOKS_REALM_ID=123",
    "PRESERVE_ME=yes",
    "",
  ].join("\n"));
  writeFileSync(path.join(root, "NimbusStack_QBO_Sandbox_Data.xlsx"), "dataset");
  writeFileSync(path.join(root, "NimbusStack_QBO_Sandbox_Data.original.xlsx"), "baseline");
  writeFileSync(path.join(root, "nimbusstack", "id_map.json"), "{}");
  writeFileSync(path.join(root, "nimbusstack", "id_map.json.run-state.json"), JSON.stringify({
    realmId: "123",
    idMapPath: path.join(root, "nimbusstack", "id_map.json"),
  }));
  writeFileSync(path.join(root, "nimbusstack", "full-load", "faults.json"), "[]");
  writeFileSync(path.join(root, "nimbusstack", "full-load", "remaining_worklist.json"), "{}");
  writeFileSync(path.join(root, "nimbusstack", "full-load", "load-warnings.json"), "[]");
  writeFileSync(path.join(root, "nimbusstack", "full-load", "reconcile-report.json"), "{}");
  writeFileSync(path.join(root, "nimbusstack", "id_map.json.counts-baseline.json"), "{}");
  return root;
}

test("plan lists generated state but preserves credentials and workbooks", () => {
  const root = fixture();
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  assert.deepEqual(plan.files.map((file) => file.relative), [
    "nimbusstack/id_map.json",
    "nimbusstack/full-load/faults.json",
    "nimbusstack/full-load/load-warnings.json",
    "nimbusstack/full-load/reconcile-report.json",
    "nimbusstack/id_map.json.counts-baseline.json",
    "nimbusstack/full-load/remaining_worklist.json",
    "nimbusstack/id_map.json.run-state.json",
  ]);
  assert.equal(plan.realmMismatch, false);
  assert.equal(plan.hasRefreshToken, true);
});

test("apply clears only org credentials and removes planned state", async () => {
  const root = fixture();
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  const result = await applyCleanup(plan, { checkLoader: false, tracked: new Set() });
  assert.equal(result.deleted.length, 7);
  const env = readFileSync(path.join(root, ".env"), "utf8");
  assert.match(env, /^QUICKBOOKS_CLIENT_ID=client$/m);
  assert.match(env, /^QUICKBOOKS_CLIENT_SECRET=secret$/m);
  assert.match(env, /^QUICKBOOKS_REFRESH_TOKEN=$/m);
  assert.match(env, /^QUICKBOOKS_REALM_ID=$/m);
  assert.match(env, /^PRESERVE_ME=yes$/m);
  assert.equal(readFileSync(path.join(root, "NimbusStack_QBO_Sandbox_Data.xlsx"), "utf8"), "dataset");
  assert.equal(readFileSync(path.join(root, "NimbusStack_QBO_Sandbox_Data.original.xlsx"), "utf8"), "baseline");
});

// The Basic path starts every run from clean local state in the company that
// is already connected, so the connection itself has to survive.
test("keep-connection removes the state and leaves the connection in .env", async () => {
  const root = fixture();
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  const result = await applyCleanup(plan, { keepConnection: true, checkLoader: false, tracked: new Set() });
  assert.equal(result.deleted.length, 7);
  assert.deepEqual(result.clearedEnv, []);
  const env = readFileSync(path.join(root, ".env"), "utf8");
  assert.match(env, /^QUICKBOOKS_REFRESH_TOKEN=refresh$/m);
  assert.match(env, /^QUICKBOOKS_REALM_ID=123$/m);
  assert.equal(existsSync(path.join(root, "nimbusstack", "id_map.json")), false);
});

test("keep-connection with revoke is refused before anything is deleted", async () => {
  const root = fixture();
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  await assert.rejects(
    applyCleanup(plan, { keepConnection: true, revoke: true, checkLoader: false, tracked: new Set() }),
    /contradict/
  );
  assert.equal(existsSync(path.join(root, "nimbusstack", "id_map.json")), true);
});

test("revocation is refused when current and saved realms differ", async () => {
  const root = fixture();
  writeFileSync(path.join(root, "nimbusstack", "id_map.json.run-state.json"), JSON.stringify({ realmId: "old" }));
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  let called = false;
  await assert.rejects(
    applyCleanup(plan, {
      revoke: true,
      checkLoader: false,
      tracked: new Set(),
      revokeImpl: async () => { called = true; },
    }),
    /Refusing to revoke/
  );
  assert.equal(called, false);
  assert.match(readFileSync(path.join(root, ".env"), "utf8"), /^QUICKBOOKS_REFRESH_TOKEN=refresh$/m);
});

test("tracked candidates are rejected before they enter the plan", () => {
  const root = fixture();
  const candidate = path.join(root, "nimbusstack", "id_map.json");
  assert.throws(() => planCleanup({ repoRoot: root, tracked: new Set([candidate]) }), /tracked file/);
});

test("an already-clean checkout without .env remains clean", async () => {
  const root = fixture();
  unlinkSync(path.join(root, ".env"));
  for (const relative of [
    "nimbusstack/id_map.json",
    "nimbusstack/id_map.json.run-state.json",
    "nimbusstack/full-load/faults.json",
    "nimbusstack/full-load/load-warnings.json",
    "nimbusstack/full-load/reconcile-report.json",
    "nimbusstack/id_map.json.counts-baseline.json",
    "nimbusstack/full-load/remaining_worklist.json",
  ]) unlinkSync(path.join(root, relative));
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  const result = await applyCleanup(plan, { checkLoader: false, tracked: new Set() });
  assert.deepEqual(result.deleted, []);
  assert.equal(existsSync(path.join(root, ".env")), false);
});

// Every file any command in this repo can write. A tool that starts writing
// new state must be added here AND to classifyName, or `npm run cleanup`
// silently leaves realm-bound state behind when switching companies.
const ALL_GENERATED_STATE = [
  "nimbusstack/id_map.json",
  "nimbusstack/id_map.json.tmp.4242",
  "nimbusstack/id_map.second-sandbox.json",
  "nimbusstack/id_map.json.run-state.json",
  "nimbusstack/id_map.json.counts-baseline.json",
  "nimbusstack/id_map.json.counts-baseline.json.tmp.4242",
  "nimbusstack/id_map.json.counts-baseline-comparison.json",
  "nimbusstack/id_map.json.counts-baseline-comparison.json.tmp.4242",
  "nimbusstack/full-load/faults.json",
  "nimbusstack/full-load/faults.dryrun.json",
  "nimbusstack/full-load/faults.json.tmp.4242",
  "nimbusstack/full-load/load-warnings.json",
  "nimbusstack/full-load/load-warnings.dryrun.json",
  "nimbusstack/full-load/reconcile-report.json",
  "nimbusstack/full-load/remaining_worklist.json",
  ".env.tmp.4242",
];

test("every generated state file is recognised and removed", async () => {
  const root = fixture();
  for (const relative of ALL_GENERATED_STATE) {
    writeFileSync(path.join(root, relative), "{}");
  }
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  const planned = new Set(plan.files.map((file) => file.relative));
  const unrecognised = ALL_GENERATED_STATE.filter((relative) => !planned.has(relative));
  assert.deepEqual(unrecognised, [], "these would survive a cleanup and leak into the next company");

  const result = await applyCleanup(plan, { checkLoader: false, tracked: new Set() });
  for (const relative of ALL_GENERATED_STATE) {
    assert.equal(existsSync(path.join(root, relative)), false, `${relative} still present`);
  }
  assert.equal(result.deleted.length, planned.size);

  // Credentials, source and workbooks are untouched.
  assert.equal(existsSync(path.join(root, "NimbusStack_QBO_Sandbox_Data.xlsx")), true);
  assert.equal(existsSync(path.join(root, "NimbusStack_QBO_Sandbox_Data.original.xlsx")), true);
  assert.match(readFileSync(path.join(root, ".env"), "utf8"), /^QUICKBOOKS_CLIENT_ID=client$/m);
});

// A baseline captured by `npm run counts` carries a realm but no run-state
// file exists until a load runs, so the realm guard has to read both.
test("a realm recorded only in a count baseline still blocks revocation", async () => {
  const root = fixture();
  unlinkSync(path.join(root, "nimbusstack", "id_map.json.run-state.json"));
  writeFileSync(
    path.join(root, "nimbusstack", "id_map.json.counts-baseline.json"),
    JSON.stringify({ realmId: "old-realm", counts: {} })
  );
  const plan = planCleanup({ repoRoot: root, tracked: new Set() });
  assert.deepEqual(plan.stateRealms, ["old-realm"]);
  assert.equal(plan.realmMismatch, true, ".env realm 123 differs from the baseline realm");

  let revokeCalled = false;
  await assert.rejects(
    applyCleanup(plan, {
      revoke: true,
      checkLoader: false,
      tracked: new Set(),
      revokeImpl: async () => { revokeCalled = true; },
    }),
    /Refusing to revoke/
  );
  assert.equal(revokeCalled, false, "must not revoke a token belonging to a different company");
});

// Fixed worktree roots so the guard's location check does not depend on where
// the tests run. The default lookup would read real processes' folders.
const ROOT = "/work/QBO_BulkFlow";
const OTHER = "/work/T24S_Base";
const here = { repoRoot: ROOT, cwdOf: () => ROOT };
const LOADER = "nimbusstack/full-load/run-load.mjs";

test("process guard detects actual Node state writers", () => {
  for (const command of [
    `node ${LOADER} --only=vendors`,
    `/opt/homebrew/bin/node ${ROOT}/${LOADER}`,
    "node --inspect=9229 -- run-load.mjs",
    `${process.execPath} ${ROOT}/${LOADER}`,
  ]) {
    assert.deepEqual(findStateWriter(`900 ${command}`, 999, here), { pid: 900, script: "run-load.mjs" });
  }
  assert.deepEqual(findStateWriter("901 node nimbusstack/full-load/snapshot-counts.mjs", 999, here), {
    pid: 901, script: "snapshot-counts.mjs",
  });
  assert.equal(findStateWriter("999 node run-load.mjs", 999, here), null);

  // ps does not quote spaces, so this checkout's absolute path is matched whole.
  const spaced = "/work/My Clients/QBO_BulkFlow";
  const noLookup = () => assert.fail("an absolute path needs no folder lookup");
  assert.deepEqual(
    findStateWriter(`904 node ${spaced}/${LOADER} --only=bills`, 999, { repoRoot: spaced, cwdOf: noLookup }),
    { pid: 904, script: "run-load.mjs" }
  );
});

test("process guard only blocks on writers from this worktree", () => {
  const cwds = { 910: OTHER, 911: ROOT, 912: `${ROOT}/nimbusstack`, 913: OTHER };
  const opts = { repoRoot: ROOT, cwdOf: (pid) => cwds[pid] ?? null };

  // Another worktree's loader, relative or absolute, leaves this one free.
  assert.equal(findStateWriter(`910 node ${LOADER}`, 999, opts), null);
  assert.equal(findStateWriter(`920 node ${OTHER}/${LOADER}`, 999, opts), null);

  // This worktree's loader blocks, even when started from a subfolder or
  // through a path that leaves another worktree and comes back.
  assert.deepEqual(findStateWriter(`912 node full-load/run-load.mjs`, 999, opts), { pid: 912, script: "run-load.mjs" });
  assert.deepEqual(findStateWriter(`913 node ../QBO_BulkFlow/${LOADER}`, 999, opts), { pid: 913, script: "run-load.mjs" });

  // Skipping another worktree's loader must not hide this worktree's.
  assert.deepEqual(findStateWriter(`910 node ${LOADER}\n911 node ${LOADER}`, 999, opts), { pid: 911, script: "run-load.mjs" });

  // A folder that cannot be read blocks rather than guessing.
  assert.deepEqual(findStateWriter(`930 node ${LOADER}`, 999, opts), { pid: 930, script: "run-load.mjs", unverified: true });
});

test("process guard compares worktree paths through symlinks", () => {
  // On macOS the temp folder is a symlink, so lsof reports a different
  // spelling of the same folder than the one the checkout was opened by.
  const root = mkdtempSync(path.join(tmpdir(), "qbo-guard-"));
  assert.deepEqual(
    findStateWriter(`940 node ${LOADER}`, 999, { repoRoot: root, cwdOf: () => realpathSync(root) }),
    { pid: 940, script: "run-load.mjs" }
  );
});

test("process guard ignores script names embedded in conversation arguments", () => {
  const context = JSON.stringify({
    article: "Run node nimbusstack/full-load/run-load.mjs --only=invoices",
    "last-assistant-message": "x".repeat(190000),
  });
  for (const command of [
    `/Applications/Editor.app/notifier ${context}`,
    `node notifier.mjs ${context}`,
    `node -e ${context}`,
    "vim nimbusstack/full-load/run-load.mjs",
    "node nimbusstack/full-load/reconcile-postload.mjs",
  ]) assert.equal(findStateWriter(`902 ${command}`, 999, here), null);

  // A long unrelated process must not hide a real loader later in the list.
  assert.deepEqual(findStateWriter(`902 notifier ${context}\n903 node run-load.mjs --some-private-argument`, 999, here), {
    pid: 903, script: "run-load.mjs",
  });
});
