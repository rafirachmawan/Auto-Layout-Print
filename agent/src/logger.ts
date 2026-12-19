import fs from "node:fs";
import path from "node:path";
import { config } from "./config";

function stamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fileStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function write(line: string): void {
  try {
    fs.mkdirSync(config.logDir, { recursive: true });
    const file = path.join(config.logDir, `agent-${fileStamp()}.log`);
    fs.appendFileSync(file, line + "\r\n", "utf8");
  } catch {
    // logging must never crash the agent
  }
}

export const log = {
  info(message: string, extra?: unknown): void {
    const suffix = extra === undefined ? "" : ` ${safeJson(extra)}`;
    const line = `[${stamp()}] INFO  ${message}${suffix}`;
    console.log(line);
    write(line);
  },
  warn(message: string, extra?: unknown): void {
    const suffix = extra === undefined ? "" : ` ${safeJson(extra)}`;
    const line = `[${stamp()}] WARN  ${message}${suffix}`;
    console.warn(line);
    write(line);
  },
  error(message: string, extra?: unknown): void {
    const suffix = extra === undefined ? "" : ` ${safeJson(extra)}`;
    const line = `[${stamp()}] ERROR ${message}${suffix}`;
    console.error(line);
    write(line);
  },
};

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
