import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function readEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  const result = {};
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals < 1) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function writeEnvValuesAtomic(filePath, updates) {
  const source = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const lines = source.split(/\r?\n/);
  for (const [key, value] of Object.entries(updates)) {
    const index = lines.findIndex((line) => line.trimStart().startsWith(`${key}=`));
    const next = `${key}=${value}`;
    if (index >= 0) lines[index] = next;
    else lines.push(next);
  }
  const output = `${lines.filter((line, index) => line || index < lines.length - 1).join("\n")}\n`;
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, output, { mode: 0o600 });
  renameSync(tmp, filePath);
}
