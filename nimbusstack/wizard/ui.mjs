// Terminal helpers for the guided wizard: prompts, menus, and running each
// step as a child process with the terminal attached.
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { REPO_ROOT } from "./context.mjs";

const tty = output.isTTY;
const paint = (code) => (text) => (tty ? `\x1b[${code}m${text}\x1b[0m` : String(text));
export const bold = paint("1");
export const dim = paint("2");
export const green = paint("32");
export const yellow = paint("33");
export const red = paint("31");
export const cyan = paint("36");

export class QuitWizard extends Error {}

// A fresh interface per question: child scripts (cleanup, for one) read stdin
// themselves, and a long-lived interface would compete with them for it.
export async function ask(question, fallback = "") {
  const rl = createInterface({ input, output });
  rl.on("SIGINT", () => {
    rl.close();
    output.write("\n");
    process.exit(130);
  });
  try {
    const suffix = fallback ? dim(` [${fallback}]`) : "";
    const answer = (await rl.question(`${question}${suffix} `)).trim();
    return answer || fallback;
  } finally {
    rl.close();
  }
}

// Reads a line in raw mode so the secret is never echoed. Without a terminal
// (piped input) there is nothing to hide it from, so fall back to ask().
export async function askSecret(question) {
  if (!input.isTTY) return ask(question);
  output.write(`${question} `);
  input.setRawMode(true);
  input.resume();
  input.setEncoding("utf8");
  try {
    return await new Promise((resolve) => {
      let value = "";
      const onData = (chunk) => {
        for (const char of chunk) {
          if (char === "\u0003") {
            output.write("\n");
            process.exit(130);
          } else if (char === "\r" || char === "\n") {
            input.off("data", onData);
            resolve(value.trim());
            return;
          } else if (char === "\u007f" || char === "\b") {
            value = value.slice(0, -1);
          } else if (char >= " ") {
            value += char;
          }
        }
      };
      input.on("data", onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    output.write("\n");
  }
}

export async function confirm(question, fallback = true) {
  for (;;) {
    const answer = (await ask(`${question} ${dim(fallback ? "(Y/n)" : "(y/N)")}`)).toLowerCase();
    if (!answer) return fallback;
    if (["y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
  }
}

export async function pause(message = "Press Enter when done.") {
  await ask(dim(message));
}

// options: [{ label, value, hint? }]. Returns the chosen value.
export async function choose(question, options, defaultIndex = 0) {
  console.log(`\n${bold(question)}`);
  options.forEach((option, index) => {
    const marker = index === defaultIndex ? cyan("›") : " ";
    const hint = option.hint ? dim(`  ${option.hint}`) : "";
    console.log(`${marker} ${index + 1}. ${option.label}${hint}`);
  });
  for (;;) {
    const answer = await ask("Choose a number:", String(defaultIndex + 1));
    const index = Number(answer) - 1;
    if (Number.isInteger(index) && options[index]) return options[index].value;
  }
}

// The options plus Quit, which ends the wizard.
export async function chooseOrQuit(question, options) {
  const next = await choose(question, [...options, { label: "Quit", value: "quit" }]);
  if (next === "quit") throw new QuitWizard();
  return next;
}

export function heading(text) {
  console.log(`\n${bold(cyan(`━━ ${text} `.padEnd(60, "━")))}`);
}

export function run(script, args = []) {
  const shown = path.relative(REPO_ROOT, script);
  console.log(dim(`\n$ node ${shown} ${args.join(" ")}`.trimEnd()));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: REPO_ROOT, stdio: "inherit" });
    child.on("exit", (code, signal) => resolve(signal ? 1 : code ?? 1));
    child.on("error", (error) => {
      console.error(red(error.message));
      resolve(1);
    });
  });
}

// Runs a script that answers with one JSON object on stdout, and returns it
// (undefined when it printed none). Its stderr still reaches the terminal.
export function runJson(script, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: REPO_ROOT, stdio: ["inherit", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const finish = (code) => {
      const line = stdout.trim().split("\n").at(-1) || "";
      let json;
      try {
        json = JSON.parse(line);
      } catch {}
      resolve({ code, json });
    };
    child.on("close", (code, signal) => finish(signal ? 1 : code ?? 1));
    child.on("error", (error) => {
      console.error(red(error.message));
      resolve({ code: 1 });
    });
  });
}

// Runs a step until it passes or the user decides to move on.
// Returns true when the step passed, false when it was skipped.
export async function step(title, script, args = [], { skippable = true } = {}) {
  heading(title);
  for (;;) {
    if ((await run(script, args)) === 0) {
      console.log(green(`✔ ${title}`));
      return true;
    }
    console.log(red(`✘ ${title} reported a problem (see the output above).`));
    const options = [{ label: "Retry", value: "retry", hint: "after fixing the issue" }];
    if (skippable) options.push({ label: "Continue anyway", value: "skip" });
    options.push({ label: "Quit", value: "quit" });
    const next = await choose("What next?", options);
    if (next === "skip") return false;
    if (next === "quit") throw new QuitWizard();
  }
}
