import type { HoldemTableState } from "../holdem/types";

export function isPublicHoldemHand(
  holdem: HoldemTableState | null | undefined,
  folded: boolean | undefined,
): boolean {
  return holdem?.street === "showdown" && holdem.showdownReason === "showdown" && !folded;
}
