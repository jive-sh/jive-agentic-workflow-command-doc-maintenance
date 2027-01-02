import { Array as Arr, Data, Option, String as Str, type Effect } from "effect";
import type { ListItem, ReadListItem, Tab } from "jive-resource-provider-document/client/index.ts";

/** The heading the Contents list follows on every project tab. */
export const CONTENTS_HEADING = { text: "Contents", level: 1 } as const;

/** Why the list can't be worked out from the document as it is, so nothing is written. */
export class ContentsNotPlanned extends Data.TaggedError("ContentsNotPlanned")<{ readonly reason: string }> {
  override get message() {
    return this.reason;
  }
}

/** A line break or a tab in a title would split its row or change its level. The control characters sort before the space. */
const hasControlCharacter = (title: string) => title.split("").some((character) => character < " ");

/**
 * What the project tab's Contents list should say: each tab inside it, depth first, its title linked to it, one level
 * deeper for each tab it is inside below the project tab.
 */
export function* expectedItems({
  tabs,
  projectTab,
}: {
  readonly tabs: ReadonlyArray<Tab>;
  readonly projectTab: string;
}): Effect.fn.Return<ReadonlyArray<ListItem>, ContentsNotPlanned> {
  const maybeProject = Arr.findFirst(tabs.entries(), ([, { id }]) => id === projectTab);
  if (Option.isNone(maybeProject)) return yield* new ContentsNotPlanned({ reason: "Missing project tab" });
  const [index, project] = maybeProject.value;
  const inside = Arr.takeWhile(tabs.slice(index + 1), ({ depth }) => depth > project.depth);
  const maybeUnrepresentable = Arr.findFirst(inside, ({ title }) => !Str.isNonEmpty(title) || hasControlCharacter(title));
  if (Option.isSome(maybeUnrepresentable)) return yield* new ContentsNotPlanned({ reason: `Unrepresentable child tab ${maybeUnrepresentable.value.id}` });
  return inside.map(({ title, url, depth }) => ({ label: title, maybeLink: Option.some(url), level: depth - project.depth - 1 }));
}

/**
 * Whether the list already says exactly that: each item's label, its link over all of the label, and its level, in order,
 * with nothing embedded in any item.
 */
export const listMatches = ({ read, expected }: { readonly read: ReadonlyArray<ReadListItem>; readonly expected: ReadonlyArray<ListItem> }): boolean =>
  read.length === expected.length &&
  Arr.zipWith(read, expected, (item, wanted) => ({ item, wanted })).every(
    ({ item, wanted }) =>
      item.label === wanted.label &&
      // Every item the list wants links its tab (`expectedItems`).
      Option.exists(wanted.maybeLink, (link) => Option.contains(item.maybeLink, link)) &&
      item.level === wanted.level &&
      !item.embedded,
  );
