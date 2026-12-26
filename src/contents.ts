import { Array, Data, Effect, Option, pipe, Schema, String } from "effect";

// The parts this package reads of Google Docs' answer to documents.get. Google leaves out a key whose value is 0, empty or not
// set: https://developers.google.com/workspace/docs/api/reference/rest/v1/documents
const zeroUnlessSent = Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));
const Link = Schema.Struct({ url: Schema.OptionFromOptionalKey(Schema.String) });
const TextStyle = Schema.Struct({ link: Schema.OptionFromOptionalKey(Link) });
const TextRun = Schema.Struct({ content: Schema.String, textStyle: Schema.OptionFromOptionalKey(TextStyle) });
const Paragraph = Schema.Struct({
  /** An element that isn't a text run is embedded, such as an image or a person's name. */
  elements: Schema.Array(Schema.Struct({ textRun: Schema.OptionFromOptionalKey(TextRun) })),
  paragraphStyle: Schema.OptionFromOptionalKey(Schema.Struct({ namedStyleType: Schema.OptionFromOptionalKey(Schema.String) })),
  bullet: Schema.OptionFromOptionalKey(Schema.Struct({ listId: Schema.OptionFromOptionalKey(Schema.String), nestingLevel: zeroUnlessSent })),
});
/** One block of a tab's body: a paragraph, or something else, such as a table or a section break. */
const BlockParts = Schema.Struct({ startIndex: zeroUnlessSent, endIndex: Schema.Number, paragraph: Schema.OptionFromOptionalKey(Paragraph) });
const DocumentTab = Schema.Struct({
  body: Schema.Struct({ content: Schema.Array(Schema.Unknown) }),
  commentAnchors: Schema.Record(
    Schema.String,
    Schema.Struct({
      ranges: Schema.Array(Schema.Struct({ startIndex: zeroUnlessSent, endIndex: Schema.OptionFromOptionalKey(Schema.Number) })).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed([])),
      ),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

interface Tab {
  readonly tabProperties: { readonly tabId: Option.Option<string>; readonly title: Option.Option<string> };
  readonly childTabs: ReadonlyArray<Tab>;
  /** The tab's own content. Only the project tab's is read. */
  readonly documentTab: Option.Option<unknown>;
}
const Tab = Schema.Struct({
  tabProperties: Schema.Struct({ tabId: Schema.OptionFromOptionalKey(Schema.String), title: Schema.OptionFromOptionalKey(Schema.String) }),
  childTabs: Schema.Array(Schema.suspend((): Schema.Decoder<Tab> => Tab)).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  documentTab: Schema.OptionFromOptionalKey(Schema.Unknown),
});
export const Document = Schema.Struct({
  documentId: Schema.OptionFromOptionalKey(Schema.String),
  /** Google sends it only to an account that can edit the document. */
  revisionId: Schema.OptionFromOptionalKey(Schema.String),
  commentsViewMode: Schema.OptionFromOptionalKey(Schema.String),
  tabs: Schema.Array(Tab),
});
export type Document = typeof Document.Type;

export interface Target {
  readonly documentId: string;
  readonly tabId: string;
}
/** A `documents.batchUpdate`, which Google refuses when the document has changed since the revision it names. */
export interface Batch {
  readonly writeControl: { readonly requiredRevisionId: string };
  readonly requests: ReadonlyArray<object>;
}
/** Why the list can't be planned from the document as it is, so nothing is written. */
export class ContentsNotPlanned extends Data.TaggedError("ContentsNotPlanned")<{ readonly reason: string }> {
  override get message() {
    return this.reason;
  }
}
const refuse = (reason: string) => Effect.fail(new ContentsNotPlanned({ reason }));

/** One line of the Contents list: a child tab's title, linked to that tab. */
interface Row {
  readonly title: string;
  readonly url: string;
  readonly depth: number;
}

/** A line break or a tab in a title would split its row or change its depth. The control characters sort before the space. */
const hasControlCharacter = (title: string) => title.split("").some((character) => character < " ");

function* rowsOf({
  tab,
  documentId,
  depth,
}: {
  readonly tab: Tab;
  readonly documentId: string;
  readonly depth: number;
}): Effect.fn.Return<ReadonlyArray<Row>, ContentsNotPlanned> {
  const rows: Array<Row> = [];
  for (const child of tab.childTabs) {
    const maybeNamed = Option.all({
      tabId: Option.filter(child.tabProperties.tabId, String.isNonEmpty),
      title: Option.filter(child.tabProperties.title, (title) => String.isNonEmpty(title) && !hasControlCharacter(title)),
    });
    if (Option.isNone(maybeNamed) || depth > 8) return yield* refuse("Unrepresentable child tab");
    const { tabId, title } = maybeNamed.value;
    rows.push({ title, depth, url: `https://docs.google.com/document/d/${documentId}/edit?tab=${tabId}` });
    rows.push(...(yield* rowsOf({ tab: child, documentId, depth: depth + 1 })));
  }
  return rows;
}

/** A block with the JSON it was read from, where a suggestion can be marked on any part, under keys not listed above. */
type Block = typeof BlockParts.Type & { readonly source: unknown };

const blockOf = (source: unknown) => Effect.map(Schema.decodeUnknownEffect(BlockParts)(source), (parts): Block => ({ ...parts, source }));
const elementsOf = (block: Block) => Option.match(block.paragraph, { onNone: () => [], onSome: ({ elements }) => elements });
/** A paragraph's text, without what is embedded in it. */
const textOf = (block: Block) =>
  Option.map(block.paragraph, ({ elements }) =>
    elements.map(({ textRun }) => Option.match(textRun, { onNone: () => "", onSome: ({ content }) => content })).join(""),
  );
const isStyled = (block: Block, style: string) =>
  pipe(
    block.paragraph,
    Option.flatMap(({ paragraphStyle }) => paragraphStyle),
    Option.flatMap(({ namedStyleType }) => namedStyleType),
    Option.contains(style),
  );
const bulletOf = (block: Block) => Option.flatMap(block.paragraph, ({ bullet }) => bullet);
const listIdOf = (block: Block) =>
  pipe(
    bulletOf(block),
    Option.flatMap(({ listId }) => listId),
    Option.filter(String.isNonEmpty),
  );

const holdsTitle = ({ block, row }: { readonly block: Block; readonly row: Row }) =>
  Option.contains(textOf(block), `${row.title}\n`) &&
  Option.match(bulletOf(block), { onNone: () => 0, onSome: ({ nestingLevel }) => nestingLevel }) === row.depth;

/** Whether a block is this row already: its title at its depth, with every character of the title linked to its tab. */
const matches = ({ block, row }: { readonly block: Block; readonly row: Row }) => {
  if (!holdsTitle({ block, row })) return false;
  let remaining = row.title.length;
  return elementsOf(block).every(({ textRun }) =>
    Option.exists(textRun, ({ content, textStyle }) => {
      const linked = Math.min(remaining, content.length);
      remaining -= linked;
      const maybeUrl = pipe(
        textStyle,
        Option.flatMap(({ link }) => link),
        Option.flatMap(({ url }) => url),
      );
      return linked === 0 || Option.contains(maybeUrl, row.url);
    }),
  );
};

const hasEmbeddedContent = (block: Block) => elementsOf(block).some(({ textRun }) => Option.isNone(textRun));
const hasSuggestions = (block: Block) => /"suggested\w+Ids"|"suggested\w+Changes"/.test(JSON.stringify(block.source));

/** The batch that makes the project tab's Contents list match its child tabs. It holds no requests when the list already does. */
export const plan = Effect.fn(function* (doc: Document, { documentId, tabId }: Target) {
  const maybeRevisionId = Option.filter(doc.revisionId, String.isNonEmpty);
  if (!Option.contains(doc.documentId, documentId) || Option.isNone(maybeRevisionId) || !Option.contains(doc.commentsViewMode, "COMMENTS_VIEW_MODE_INCLUDED")) {
    return yield* refuse("Incomplete Docs response");
  }
  const maybeTab = Array.findFirst(doc.tabs, ({ tabProperties }) => Option.contains(tabProperties.tabId, tabId));
  if (Option.isNone(maybeTab) || Option.isNone(maybeTab.value.documentTab)) return yield* refuse("Missing project tab");
  const { body, commentAnchors } = yield* Schema.decodeUnknownEffect(DocumentTab)(maybeTab.value.documentTab.value);
  const blocks = yield* Effect.forEach(body.content, blockOf);
  const headings = blocks.filter((block) => Option.contains(textOf(block), "Contents\n") && isStyled(block, "HEADING_1"));
  const maybeHeading = Option.filter(Array.head(headings), () => headings.length === 1);
  if (Option.isNone(maybeHeading)) return yield* refuse("Cannot identify a unique Contents heading");
  const heading = maybeHeading.value;
  const following = blocks.slice(blocks.indexOf(heading) + 1);
  const maybeNext = Array.head(following);
  const rows = Option.match(Option.flatMap(maybeNext, listIdOf), {
    onNone: () => [],
    onSome: (listId) => Array.takeWhile(following, (block) => Option.contains(listIdOf(block), listId)),
  });
  const expected = yield* rowsOf({ tab: maybeTab.value, documentId, depth: 0 });
  const pairs = Array.zipWith(rows, expected, (block, row) => ({ block, row }));
  const isSameLength = rows.length === expected.length;
  const batchOf = (requests: ReadonlyArray<object>): Batch => ({ writeControl: { requiredRevisionId: maybeRevisionId.value }, requests });
  if (isSameLength && pairs.every(matches)) return batchOf([]);

  // The heading and the newline separating the managed list from later content survive a rebuild.
  const isBlank = rows.length === 0 && Option.exists(maybeNext, (next) => Option.contains(textOf(next), "\n") && isStyled(next, "NORMAL_TEXT"));
  const start = Option.match(Array.head(rows), { onNone: () => (isBlank ? heading.endIndex : heading.endIndex - 1), onSome: ({ startIndex }) => startIndex });
  const end = Option.match(Array.last(rows), { onNone: () => start, onSome: ({ endIndex }) => endIndex - 1 });
  const range = (startIndex: number, endIndex: number) => ({ tabId, startIndex, endIndex });
  if (rows.some(hasEmbeddedContent) || rows.some(hasSuggestions)) return yield* refuse("List contains embedded content or suggestions");
  // Link-only repairs retain the characters under any comments on the list itself.
  if (isSameLength && pairs.every(holdsTitle)) {
    return batchOf(
      pairs
        .filter((pair) => !matches(pair))
        .map(({ block, row }) => ({
          updateTextStyle: { range: range(block.startIndex, block.endIndex - 1), textStyle: { link: { url: row.url } }, fields: "link" },
        })),
    );
  }
  for (const { ranges } of Object.values(commentAnchors)) {
    const isOverList = ranges.some(
      ({ startIndex, endIndex }) => startIndex < end && Option.match(endIndex, { onNone: () => true, onSome: (commentEnd) => commentEnd > start }),
    );
    if (ranges.length === 0 || isOverList) return yield* refuse("Cannot replace commented Contents text");
  }
  const requests: Array<object> = [];
  if (rows.length > 0) {
    requests.push({ deleteParagraphBullets: { range: range(start, end + 1) } });
    if (end > start) requests.push({ deleteContentRange: { range: range(start, end) } });
  }
  if (expected.length === 0) return batchOf(requests);
  const prefix = rows.length > 0 || isBlank ? "" : "\n";
  const value = expected.map((row) => "\t".repeat(row.depth) + row.title).join("\n");
  requests.push({ insertText: { location: { tabId, index: start }, text: prefix + value } });
  let cursor = start + prefix.length;
  const listRange = range(cursor, cursor + value.length);
  if (prefix !== "") requests.push({ updateParagraphStyle: { range: listRange, paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" } });
  for (const row of expected) {
    const titleStart = cursor + row.depth;
    requests.push({ updateTextStyle: { range: range(titleStart, titleStart + row.title.length), textStyle: { link: { url: row.url } }, fields: "link" } });
    cursor = titleStart + row.title.length + 1;
  }
  requests.push({ createParagraphBullets: { range: listRange, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } });
  return batchOf(requests);
});
