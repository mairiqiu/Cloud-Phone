import { readFileSync } from "node:fs";

// Resolve relative to this module, not the working directory or environment.
// The package manifest is the single source of truth for the backend version.
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
if (typeof version !== "string" || !version.trim()) {
  throw new Error("Missing version in backend package.json");
}
export const APP_VERSION = version;
