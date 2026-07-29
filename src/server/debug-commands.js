export const DEBUG_ACTION_NAMES = Object.freeze([
  "status", "stop", "roam", "look", "sneak", "jump", "follow", "world",
  "mine", "place", "craft", "interact", "container", "pickup", "eat",
  "armor", "fight", "fish", "bucket", "animal", "sleep"
]);

export function parseDebugCommand(message, prefix = "!bot") {
  const input = String(message || "").trim();
  const normalizedPrefix = String(prefix || "!bot").trim();
  if (!input || !normalizedPrefix) return null;
  if (input.toLowerCase() === normalizedPrefix.toLowerCase()) return { type: "list" };
  if (!input.toLowerCase().startsWith(`${normalizedPrefix.toLowerCase()} `)) return null;

  const argument = input.slice(normalizedPrefix.length).trim().toLowerCase();
  if (!argument || argument === "actions" || argument === "list" || argument === "help") {
    return { type: "list" };
  }
  const expression = argument.startsWith("run ")
    ? argument.slice(4).trim()
    : argument.startsWith("sequence ")
      ? argument.slice(9).trim()
      : argument;
  const parts = expression.split(/[;,]/).map((part) => part.trim()).filter(Boolean);
  const steps = parts.map(parseDebugStep);
  if (steps.some((step) => !step)) return { type: "invalid", expression };
  if (steps.length === 1 && steps[0].delayMs === 0) return { type: "run", action: steps[0].action };
  return { type: "sequence", steps };
}

function parseDebugStep(value) {
  const match = String(value).match(/^(?:(?:after|delay)\s+)?(?:(\d+(?:\.\d+)?)\s*(ms|s|m)\s+)?([a-z_]+)$/i);
  if (!match) return null;
  const amount = Number(match[1] || 0);
  const unit = match[2] || "ms";
  const multiplier = unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  const delayMs = Math.round(amount * multiplier);
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 600_000) return null;
  return { action: match[3].toLowerCase(), delayMs };
}
