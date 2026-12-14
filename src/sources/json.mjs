import { tr } from "../i18n.mjs";
import { BridgeError } from "../errors.mjs";
import { fetchJson } from "../http.mjs";
import { normalizeReading } from "../reading.mjs";

export function parseJsonReading(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new BridgeError(tr("the JSON source did not return a reading object", "a fonte JSON não retornou um objeto de leitura"), {
      code: "INVALID_JSON_READING",
    });
  }
  return normalizeReading(data, "JSON");
}

export class JsonSource {
  constructor(config) {
    this.url = new URL(config.jsonSource.url);
    this.timeoutMs = config.requestTimeoutMs;
    this.token = config.jsonSource.token;
  }

  async getReading(_now, signal) {
    const headers = { accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const { data, response } = await fetchJson(this.url, {
      headers,
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (response.status === 204) {
      throw new BridgeError(tr("the source has no reading yet", "a fonte ainda não tem leitura"), { code: "NO_READING" });
    }
    return parseJsonReading(data);
  }
}
