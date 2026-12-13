import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configRevision, editableValuesFromConfig, validateConfigDocument } from "./config-editor.mjs";
import { createConfigSnapshot } from "./config-history.mjs";
import { BridgeError, safeErrorMessage } from "./errors.mjs";
import { parseEnv } from "./env.mjs";
import { getAppLanguage, setAppLanguage, tr } from "./i18n.mjs";

async function optionalText(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// These are connection choices or settings the user actually reviews in setup.
// The console also asks about individual alarm rules; the graphical wizard does not.
const reviewed = new Set([
  "CONFIG_SCHEMA_VERSION", "CONFIG_GENERATION", "APP_LANGUAGE", "GLUCOSE_SOURCE",
  "AWTRIX_HOST", "AWTRIX_USERNAME", "NIGHTSCOUT_URL", "JSON_SOURCE_URL", "DISPLAY_UNITS",
  "LOW_THRESHOLD_MGDL", "HIGH_THRESHOLD_MGDL", "STALE_AFTER_MINUTES", "SENSOR_LIFETIME_DAYS",
  "GLUCOSE_ALARM_ENABLED",
]);
const consoleRules = new Set([
  "GLUCOSE_ALARM_UP_SLIGHT_THRESHOLD_MGDL", "GLUCOSE_ALARM_DOWN_THRESHOLD_MGDL",
  "GLUCOSE_ALARM_DOUBLE_UP_ENABLED", "GLUCOSE_ALARM_NO_DATA_ENABLED", "GLUCOSE_ALARM_HYSTERESIS_MGDL",
  "GLUCOSE_ALARM_COOLDOWN_MINUTES", "GLUCOSE_ALARM_ON_STARTUP_EXTREME", "GLUCOSE_ALARM_ON_RECOVERY_EXTREME",
  "GLUCOSE_ALARM_MAX_DELIVERY_ATTEMPTS", "GLUCOSE_ALARM_DELIVERY_RETRY_SECONDS",
]);

function mergePreferences(stagedText, previousText, mode) {
  const preserve = new Set([
    ...Object.keys(parseEnv(stagedText)), "COLOR_LOW", "COLOR_HIGH", "COLOR_IN_RANGE",
    "COLOR_UNAVAILABLE", "AWTRIX_STALE_EXPIRY",
  ]);
  for (const key of reviewed) preserve.delete(key);
  if (mode === "console") for (const key of consoleRules) preserve.delete(key);
  const oldAssignments = new Map();
  const assignment = /^\s*([a-z_][a-z0-9_]*)\s*=(.*)$/i;
  for (const line of previousText.split(/\r?\n/)) {
    const match = line.match(assignment);
    const key = match?.[1].toUpperCase();
    if (preserve.has(key)) oldAssignments.set(key, key + "=" + match[2]);
  }
  const result = stagedText.trimEnd().split(/\r?\n/).map((line) => {
    const key = line.match(assignment)?.[1].toUpperCase();
    if (!oldAssignments.has(key)) return line;
    const previous = oldAssignments.get(key);
    oldAssignments.delete(key);
    return previous;
  });
  return [...result, ...oldAssignments.values(), ""].join(stagedText.includes("\r\n") ? "\r\n" : "\n");
}

async function main() {
  const [action, root, expectedRevision, mode] = process.argv.slice(2);
  const envPath = join(root, ".env");
  const vaultPath = join(root, ".secrets", "vault.json");
  const [envText, vaultText] = await Promise.all([optionalText(envPath), optionalText(vaultPath)]);
  const revision = configRevision(JSON.stringify([envText, vaultText]));
  setAppLanguage(getAppLanguage(parseEnv(envText ?? "")));
  let previous = null;
  if (envText !== null) {
    try {
      previous = validateConfigDocument(envText, vaultText);
    } catch (error) {
      if (!(error instanceof BridgeError)) throw error;
      // Allow setup to repair an invalid installation without backing up unsafe values.
    }
  }
  if (action === "read") {
    const values = previous ? editableValuesFromConfig(previous) : null;
    process.stdout.write(JSON.stringify({ revision, values }));
    return;
  }
  if (action !== "prepare" || !["console", "graphical"].includes(mode)) throw new Error("Invalid setup operation");
  if (revision !== expectedRevision) {
    throw new BridgeError(tr("Settings changed while setup was open. Reopen setup and try again.",
      "A configuração mudou enquanto o assistente estava aberto. Reabra-o e tente novamente."));
  }

  // The configurator owns the shared write lock through validation, snapshot and commit.
  const stagedPath = join(root, ".env.new");
  const stagedText = await readFile(stagedPath, "utf8");
  const stagedVault = await readFile(join(root, ".secrets", "vault.json.new"), "utf8");
  const next = previous ? mergePreferences(stagedText, envText, mode) : stagedText;
  validateConfigDocument(next, stagedVault);
  if (previous) await createConfigSnapshot({ envPath, vaultPath, reason: "before-setup" });
  if (next !== stagedText) await writeFile(stagedPath, next, "utf8");
}

main().catch((error) => {
  process.stderr.write(safeErrorMessage(error) + "\n");
  process.exitCode = 1;
});
