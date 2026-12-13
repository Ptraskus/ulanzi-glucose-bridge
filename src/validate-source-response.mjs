import { readFileSync } from "node:fs";
import { parseJsonReading } from "./sources/json.mjs";
import { parseNightscoutReading } from "./sources/nightscout.mjs";

// The wizard supplies the raw HTTP body on stdin. Never print response data
// or JSON parser errors: both can contain readings or credentials.
try {
  const data = JSON.parse(readFileSync(0, "utf8"));
  const source = process.argv[2];
  if (source === "nightscout") parseNightscoutReading(data);
  else if (source === "json") parseJsonReading(data);
  else process.exitCode = 1;
} catch (error) {
  process.exitCode = error.code === "NO_READING" ? 2 : 1;
}
