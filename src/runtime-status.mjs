import { isGlucoseDisplayState, nonNumericDisplay, warmupPresentation } from "./reading.mjs";

function isoTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function createRuntimeHealth({
  instanceId = `pid-${process.pid}`,
  startedAt = new Date(),
  alarmEnabled = false,
  sourceMode = null,
} = {}) {
  const simulated = sourceMode === "mock";
  const automaticAlarmsEnabled = alarmEnabled && !simulated;
  return {
    bridge: {
      instanceId,
      startedAt: isoTimestamp(startedAt),
      nextCycleAt: null,
      cycleDeadlineAt: null,
    },
    source: {
      mode: sourceMode,
      simulated,
      state: "waiting",
      lastAttemptAt: null,
      lastSuccessAt: null,
      consecutiveFailures: 0,
      lastError: null,
    },
    clock: {
      state: "unknown",
      offsetSeconds: null,
      observedAt: null,
      message: null,
    },
    tc001: {
      state: "waiting",
      lastAttemptAt: null,
      lastConfirmedAt: null,
      lastConfirmedReadingTimestamp: null,
      mode: null,
      lastError: null,
    },
    sound: {
      enabled: automaticAlarmsEnabled,
      state: automaticAlarmsEnabled ? "idle" : "disabled",
      pendingKind: null,
      pendingAttempts: 0,
      pendingMaxAttempts: 0,
      lastAttemptAt: null,
      lastConfirmedAt: null,
      lastKind: null,
      lastOrigin: null,
      lastAttemptOrigin: null,
      lastRequestId: null,
      lastTestRequestId: null,
      lastTestState: null,
      lastTestConfirmedAt: null,
      lastTestError: null,
      lastError: null,
    },
    deviceSound: {
      state: "unknown",
      supported: null,
      mode: null,
      reason: null,
      soundEnabled: null,
      buzzerVolume: null,
      observedAt: null,
      lastRequestId: null,
      lastRequestKind: null,
      lastRequestState: null,
      lastRequestCompletedAt: null,
      lastRequestError: null,
    },
  };
}

function healthStatus(state, health, readingTimestamp, sensorEnded = false) {
  if (health.source.state === "error" || health.tc001.state === "error") return "degraded";
  if (health.clock.state === "warning" || health.clock.state === "error") return "degraded";
  if (health.sound.state === "error") return "degraded";
  if (
    health.sound.enabled === true &&
    health.deviceSound.supported === true &&
    (health.deviceSound.state === "muted" || health.deviceSound.state === "silent")
  ) {
    return "degraded";
  }
  if (state.kind === "replace-sensor" || sensorEnded) return "action-required";
  if (state.kind === "sensor-warmup") return "warming-up";
  if (state.kind === "unavailable") return "unavailable";
  if (
    readingTimestamp &&
    health.source.state === "connected" &&
    health.tc001.state === "confirmed" &&
    health.tc001.lastConfirmedReadingTimestamp !== readingTimestamp
  ) {
    return "starting";
  }
  if (
    health.source.state === "waiting" ||
    health.source.state === "connecting" ||
    health.tc001.state === "waiting" ||
    health.tc001.state === "sending"
  ) {
    return "starting";
  }
  return "active";
}

export function runtimeStatus(state, reading, health, now = new Date()) {
  if (health instanceof Date) {
    now = health;
    health = null;
  }
  const defaults = createRuntimeHealth({ startedAt: now });
  const safeHealth = {
    bridge: { ...defaults.bridge, ...health?.bridge },
    source: { ...defaults.source, ...health?.source },
    clock: { ...defaults.clock, ...health?.clock },
    tc001: { ...defaults.tc001, ...health?.tc001 },
    sound: { ...defaults.sound, ...health?.sound },
    deviceSound: { ...defaults.deviceSound, ...health?.deviceSound },
  };
  const sensorStartedAt = isoTimestamp(state.sensorStartedAt);
  const sampleTimestamp = isoTimestamp(reading?.timestamp);
  const sampleMs = Math.min(Date.parse(sampleTimestamp), reading?.firstReceivedAtMs ?? Infinity);
  const startMs = Date.parse(sensorStartedAt);
  const readingTimestamp = startMs <= now.getTime() && sampleMs < startMs ? null : sampleTimestamp;
  const sensorEndsAt = isoTimestamp(state.sensorEndsAt);
  const sensorEndsAtMs = sensorEndsAt ? new Date(sensorEndsAt).getTime() : Number.NaN;
  const sensorEnded = Number.isFinite(sensorEndsAtMs) && sensorEndsAtMs <= now.getTime();
  const waitExpired = state.kind === "sensor-warmup" && (sensorEnded || state.warmupTrackingEndsAt <= now);
  if (waitExpired || (isGlucoseDisplayState(state) && state.expiresAtMs <= now.getTime())) {
    state = { ...state, ...nonNumericDisplay(sensorEnded, state.language ?? "en", state.colors ?? {}) };
  }
  const warmingUp = state.kind === "sensor-warmup";
  if (warmingUp) {
    state = { ...state, ...warmupPresentation(state.warmupEndsAt, now, state.language ?? "en") };
    // The next observation cancels obsolete pending alarms. Do not advertise
    // one to the Windows fallback in the meantime (for example during recovery).
    if (safeHealth.sound.lastAttemptOrigin === "automatic" && safeHealth.sound.pendingKind) {
      Object.assign(safeHealth.sound, {
        state: safeHealth.sound.lastConfirmedAt ? "confirmed" : "idle",
        pendingKind: null, pendingAttempts: 0, pendingMaxAttempts: 0, lastError: null,
      });
    }
  }
  const available = isGlucoseDisplayState(state);
  let sensorStatus = sensorStartedAt ? "awaiting-reading" : "unknown";
  if (sensorStartedAt && readingTimestamp) sensorStatus = "active";
  if (sensorEnded) sensorStatus = "replace";
  if (warmingUp) sensorStatus = "warmup";
  const expiresAt =
    available && Number.isFinite(state.lifetimeMs)
      ? new Date(state.expiresAtMs ?? now.getTime() + state.lifetimeMs).toISOString()
      : null;
  return {
    version: 2,
    // Campos legados mantêm compatibilidade com versões anteriores da bandeja.
    status: available ? "active" : state.kind,
    text: state.text,
    displayUnits: state.displayUnits === "mmol" ? "mmol" : "mgdl",
    language: state.language === "pt-BR" ? "pt-BR" : "en",
    kind: state.kind,
    textColor: state.textColor,
    trend: available ? reading?.trend ?? "unknown" : null,
    readingTimestamp: available ? readingTimestamp : null,
    expiresAt,
    writtenAt: now.toISOString(),
    healthStatus: healthStatus(state, safeHealth, readingTimestamp, sensorEnded),
    bridge: { ...safeHealth.bridge },
    source: { ...safeHealth.source },
    clock: { ...safeHealth.clock },
    reading: {
      displayUnits: state.displayUnits === "mmol" ? "mmol" : "mgdl",
      timestamp: readingTimestamp,
      expiresAt,
    },
    sensor: {
      status: sensorStatus,
      startedAt: sensorStartedAt,
      expectedEndAt: sensorEndsAt,
      warmupEndsAt: warmingUp ? isoTimestamp(state.warmupEndsAt) : null,
      warmupTrackingEndsAt: warmingUp ? isoTimestamp(state.warmupTrackingEndsAt) : null,
      warmupMinutesRemaining: warmingUp ? state.warmupMinutesRemaining : null,
    },
    tc001: { ...safeHealth.tc001 },
    sound: { ...safeHealth.sound },
    deviceSound: { ...safeHealth.deviceSound },
  };
}
