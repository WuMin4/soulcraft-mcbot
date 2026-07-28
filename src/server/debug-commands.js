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
  const action = argument.startsWith("run ") ? argument.slice(4).trim() : argument;
  return { type: "run", action };
}
