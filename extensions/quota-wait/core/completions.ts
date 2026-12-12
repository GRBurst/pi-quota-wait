// What pi's editor offers while a slash command's argument is typed: the
// command's argument slots, in the order the command reads them. pi replaces
// everything typed after the command with the offered value, so a value carries
// the slots typed before it while the label is the slot alone.

/** One argument slot: what the command reads here, and what the picker says about it. */
export interface ArgumentSlot {
  readonly value: string;
  readonly description?: string;
}

/** One row of pi's completion picker. */
export interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

// The argument prefix as three parts: the slots typed in full, the text being
// typed now, and the text before it (one space between the slots, as the
// command reads them however the user spaced them).
function splitArgument(prefix: string): { committed: number; partial: string; before: string } {
  if (prefix.trim() === "") return { committed: 0, partial: "", before: "" };
  const tokens = prefix.trim().split(/\s+/);
  const trailing = /\s$/.test(prefix);
  const committed = trailing ? tokens.length : tokens.length - 1;
  return {
    committed,
    partial: trailing ? "" : (tokens.at(-1) ?? ""),
    before: committed > 0 ? `${tokens.slice(0, committed).join(" ")} ` : "",
  };
}

/**
 * The rows pi offers for an argument prefix: the slot being typed, if any, or
 * nothing (pi wants nothing at all rather than an empty list).
 */
export function completeArgument(prefix: string, slots: readonly ArgumentSlot[]): CompletionItem[] | null {
  // A slot the user cannot type is no slot: pi's editor wants a value it can type.
  const typeable = slots.filter((s) => s.value.trim() !== "");
  const { committed, partial, before } = splitArgument(prefix);
  const slot = typeable[committed];
  if (slot === undefined || !slot.value.toLowerCase().startsWith(partial.toLowerCase())) return null;
  return [{ value: `${before}${slot.value}`, label: slot.value, ...(slot.description === undefined ? {} : { description: slot.description }) }];
}