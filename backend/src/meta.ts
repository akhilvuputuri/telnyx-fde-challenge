// One gate for every value that arrives from Telnyx: MCP `params._meta`
// values and the fields the dynamic-variables webhook reads.
//
// The assistant's MCP-server `extra_meta` setting carries values like
// "{{telnyx_conversation_id}}" and Telnyx fills the {{variables}} per
// conversation — but a variable with no value arrives as its literal text
// (measured: over chat, `telnyx_end_user_target` arrives as the string
// "{{telnyx_end_user_target}}"). Values must therefore be read through this
// helper: an unfilled placeholder must never name a CallSession or
// CallerProfile actor, because then every caller would share one session
// named "{{telnyx_conversation_id}}" and one verification would unlock
// parcels for everyone.

// A usable value: a string that is neither empty nor an unfilled
// placeholder. Non-strings are unusable.
export function usableValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value === "") return null;
  if (value.includes("{{") || value.includes("}}")) return null;
  return value;
}

// Telnyx conversation ids are UUIDs; anything else means the value is not a
// conversation id from the platform.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A usable conversation id: usable by the rules above, and a UUID.
export function usableConversationId(value: unknown): string | null {
  const candidate = usableValue(value);
  return candidate !== null && UUID_PATTERN.test(candidate) ? candidate : null;
}
