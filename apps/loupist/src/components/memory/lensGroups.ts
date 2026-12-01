import type { LensKind } from "../../types";

/**
 * The groups of the Lens page, in the order the page shows them. This list alone decides
 * which groups exist: a new kind of item is one entry here plus its copy in every locale,
 * the name in `memoryPage.groups.<id>` and `explain`, `empty` and `kind` in `lensPage.groups.<id>`.
 * The host reads the names (`agent_harness/interface.rs`) to tell the agent what the page calls a group.
 */
export type LensGroup = {
  /** Names the group's copy and its `data-lens-group`. */
  id: LensKind;
  /** The stored kinds the group holds. */
  kinds: readonly LensKind[];
  /** The user can add an item here by hand. */
  add?: "principle";
  /** One page that can be neither left out of answers nor removed. */
  fixed?: boolean;
  /** "Not consulted yet" is worth saying: the item exists to shape answers. */
  meantForAnswers?: boolean;
};

export const LENS_GROUPS: readonly LensGroup[] = [
  { id: "principle", kinds: ["principle"], add: "principle", meantForAnswers: true },
  { id: "perspective", kinds: ["perspective"], fixed: true },
  { id: "method", kinds: ["method"], meantForAnswers: true },
  { id: "subject", kinds: ["subject"] },
  { id: "idea", kinds: ["idea"] },
];

export const groupOf = (kind: LensKind): LensGroup | undefined => LENS_GROUPS.find(group => group.kinds.includes(kind));
