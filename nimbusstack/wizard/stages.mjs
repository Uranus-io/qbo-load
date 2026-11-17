// One line per stage: a spinner while it runs, then ✔ or ✘ with a short
// detail. Everything a stage's scripts print goes to the log file instead of
// the terminal, so a run reads as a checklist; the log keeps the whole story.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stdout as output } from "node:process";
import { REPO_ROOT } from "./context.mjs";
import { cyan, dim, green, red } from "./ui.mjs";

export const LOG_PATH = path.join(REPO_ROOT, "logs", "basic.log");
export const LOG_SHOWN = path.relative(REPO_ROOT, LOG_PATH);

const LABEL_WIDTH = 17;
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const MAX_LINE = 110;

// A stage that did not pass. `detail` goes on the ✘ line, `lines` under it,
// and `advice` into the closing message.
export class StageFailure extends Error {
  constructor(detail, lines = [], { advice, kind } = {}) {
    super(detail);
    this.detail = detail;
    this.lines = lines;
    this.advice = advice;
    this.kind = kind;
  }
}

export function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

const clip = (line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line);

// The lines of a script's output that say what went wrong: its own FAIL and
// error lines, or, when it printed none, its last few lines.
const TROUBLE = /\bFAIL(?:ED|S)?\b|✘|error|refus|could not|cannot|missing|not found|already in QBO|disagree|differ|did not/i;

export function keyLines(text, { pattern = TROUBLE, max = 4 } = {}) {
  const lines = stripAnsi(text)
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  const picked = [...new Set(lines.filter((line) => pattern.test(line)))];
  return (picked.length ? picked : lines.slice(-3)).slice(0, max).map(clip);
}

// The loader's faults, as lines a person can act on.
export function faultLines(faults, max = 3) {
  const lines = (faults || []).slice(0, max).map((fault) => clip(`${fault.bId ?? fault.step}: ${fault.fault}`));
  if ((faults || []).length > max) lines.push(`(${faults.length - max} more in nimbusstack/full-load/faults.json)`);
  return lines;
}

const DOC_NOUNS = {
  Invoice: ["invoice", "invoices"],
  Bill: ["bill", "bills"],
  SalesReceipt: ["sales receipt", "sales receipts"],
  CreditMemo: ["credit memo", "credit memos"],
  Estimate: ["estimate", "estimates"],
};

// check-existing's findings in one line: "found 13 invoices and 12 bills".
export function summarizeExisting(text) {
  const found = [];
  for (const match of stripAnsi(text).matchAll(/^\s*(\w+)\s+\d+ looked up, (\d+) already in QBO/gm)) {
    const count = Number(match[2]);
    const [one, many] = DOC_NOUNS[match[1]] || [match[1], match[1]];
    found.push(`${count} ${count === 1 ? one : many}`);
  }
  if (!found.length) return undefined;
  return `found ${found.length > 1 ? `${found.slice(0, -1).join(", ")} and ${found.at(-1)}` : found[0]}`;
}

export function openLog(title) {
  mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  writeFileSync(LOG_PATH, `${title} — ${new Date().toISOString()}\n`);
}

export function log(text) {
  try {
    appendFileSync(LOG_PATH, text);
  } catch {
    // A log that cannot be written must not stop the run it describes.
  }
}

// Runs one script with its output going to the log. Resolves { code, output }.
export function quiet(script, args = []) {
  log(`\n$ node ${path.relative(REPO_ROOT, script)} ${args.join(" ")}\n`.replace(/ \n$/, "\n"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    const take = (chunk) => {
      const piece = chunk.toString();
      text += piece;
      log(piece);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (code, signal) => {
      const exit = signal ? 1 : code ?? 1;
      log(`[exit ${exit}]\n`);
      resolve({ code: exit, output: stripAnsi(text) });
    });
    child.on("error", (error) => {
      log(`[${error.message}]\n`);
      resolve({ code: 1, output: error.message });
    });
  });
}

// Throws when a script did not pass, with its key lines under the ✘.
export function requireOk(result, detail) {
  if (result.code !== 0) throw new StageFailure(detail, keyLines(result.output));
  return result;
}

const elapsed = (since) => {
  const seconds = Math.floor((Date.now() - since) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

// A finished stage's line, for results that need no script to run.
export function say(ok, label, detail = "") {
  console.log(`${ok ? green("✔") : red("✘")} ${label.padEnd(LABEL_WIDTH)} ${detail}`.trimEnd());
  log(`== ${label}: ${ok ? "passed" : "FAILED"}${detail ? ` (${stripAnsi(detail)})` : ""} ==\n`);
}

// Runs `work` as one stage and returns what it returns, which is the detail
// shown on the ✔ line. A StageFailure prints the ✘ line and the lines under
// it, then propagates with `stage` set to this label.
export async function stage(label, work) {
  log(`\n== ${label} ==\n`);
  const started = Date.now();
  const live = output.isTTY;
  let frame = 0;
  const draw = () => output.write(`\r\x1b[2K${cyan(FRAMES[frame++ % FRAMES.length])} ${label.padEnd(LABEL_WIDTH)} ${dim(elapsed(started))}`);
  const timer = live ? setInterval(draw, 100) : undefined;
  if (live) draw();
  const clear = () => {
    if (timer) clearInterval(timer);
    if (live) output.write("\r\x1b[2K");
  };
  try {
    const detail = await work();
    clear();
    say(true, label, detail);
    return detail;
  } catch (error) {
    clear();
    // Anything but a StageFailure is a fault in this code, not in the data:
    // the log keeps its stack for whoever has to fix it.
    if (!(error instanceof StageFailure)) log(`\n${error?.stack ?? error}\n`);
    const failure = error instanceof StageFailure ? error : new StageFailure(error?.message ?? String(error));
    say(false, label, failure.detail);
    for (const line of failure.lines) console.log(dim(`    ${line}`));
    failure.stage = label;
    throw failure;
  }
}
