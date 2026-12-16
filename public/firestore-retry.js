const PACIFIC_ZONE = "America/Los_Angeles";

function zonedParts(date) {
  return Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date).map((part) => [part.type, part.value]));
}

function nextPacificMidnightDelay(now = new Date()) {
  const parts = zonedParts(now);
  const tomorrow = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1));
  const targetWallClock = Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate());
  const offsetParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(targetWallClock)).map((part) => [part.type, part.value]));
  const displayedWallClock = Date.UTC(
    Number(offsetParts.year), Number(offsetParts.month) - 1, Number(offsetParts.day),
    Number(offsetParts.hour), Number(offsetParts.minute), Number(offsetParts.second)
  );
  const zoneOffset = displayedWallClock - targetWallClock;
  const resetAt = targetWallClock - zoneOffset;
  return Math.max(60_000, resetAt - now.getTime() + 2 * 60_000);
}

export function firestoreRetryDelay(error, previousDelayMs = 0) {
  if (error?.code === "resource-exhausted") {
    const now = new Date();
    const hourInPacific = Number(zonedParts(now).hour);
    // Keep checking shortly after midnight Pacific in case quota restoration
    // takes a few minutes. Otherwise, sleep until the next daily reset.
    if (hourInPacific < 4) return 15 * 60_000 + Math.floor(Math.random() * 60_000);
    return nextPacificMidnightDelay(now) + Math.floor(Math.random() * 60_000);
  }
  if (error?.code === "unavailable" || error?.code === "deadline-exceeded") {
    return Math.min(previousDelayMs ? previousDelayMs * 2 : 30_000, 5 * 60_000);
  }
  return 0;
}
