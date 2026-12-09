interface TextRun { content: string; textStyle?: { link?: { url?: string } } }
interface Paragraph {
  elements: { textRun?: TextRun }[]
  paragraphStyle?: { namedStyleType?: string }
  bullet?: { listId: string; nestingLevel?: number }
}
interface Block { startIndex: number; endIndex: number; paragraph?: Paragraph }
interface Tab {
  tabProperties: { title: string; tabId: string }
  childTabs?: Tab[]
  documentTab?: {
    body: { content: Block[] }
    commentAnchors?: Record<string, { ranges?: { startIndex?: number; endIndex?: number }[] }>
  }
}
export interface Document {
  documentId: string
  revisionId: string
  commentsViewMode: string
  tabs: Tab[]
}
export interface Target { documentId: string; tabId: string }
interface Row { title: string; url: string; depth: number }

function children(tab: Tab, documentId: string, depth = 0): Row[] {
  return (tab.childTabs ?? []).flatMap(child => {
    const { title, tabId } = child.tabProperties
    if (!tabId || !title || /[\u0000-\u001f]/u.test(title) || depth > 8) throw Error("Unrepresentable child tab")
    return [{ title, depth, url: `https://docs.google.com/document/d/${documentId}/edit?tab=${tabId}` }, ...children(child, documentId, depth + 1)]
  })
}
const text = (block?: Block) => block?.paragraph?.elements.map(e => e.textRun?.content ?? "").join("")

function matches(block: Block, row: Row) {
  if (text(block) !== row.title + "\n" || (block.paragraph?.bullet?.nestingLevel ?? 0) !== row.depth) return false
  let remaining = row.title.length
  return block.paragraph!.elements.every(({ textRun }) => {
    if (!textRun) return false
    const linked = Math.min(remaining, textRun.content.length)
    remaining -= linked
    return !linked || textRun.textStyle?.link?.url === row.url
  })
}

export function plan(doc: Document, { documentId, tabId }: Target) {
  if (doc.documentId !== documentId || !doc.revisionId || doc.commentsViewMode !== "COMMENTS_VIEW_MODE_INCLUDED") throw Error("Incomplete Docs response")
  const tab = doc.tabs.find(t => t.tabProperties.tabId === tabId)
  if (!tab?.documentTab) throw Error("Missing project tab")
  const { body, commentAnchors } = tab.documentTab
  const headings = body.content.filter(p => text(p) === "Contents\n" && p.paragraph?.paragraphStyle?.namedStyleType === "HEADING_1")
  if (headings.length !== 1) throw Error("Cannot identify a unique Contents heading")
  const heading = headings[0]!
  const following = body.content.slice(body.content.indexOf(heading) + 1)
  const rows: Block[] = []
  const listId = following[0]?.paragraph?.bullet?.listId
  for (const block of following) {
    if (!listId || block.paragraph?.bullet?.listId !== listId) break
    rows.push(block)
  }
  const expected = children(tab, documentId)
  const requests: object[] = []
  const batch = { writeControl: { requiredRevisionId: doc.revisionId }, requests }
  if (rows.length === expected.length && rows.every((b, i) => matches(b, expected[i]!))) return batch

  // The heading and the newline separating the managed list from later content survive a rebuild.
  const blank = !rows.length && text(following[0]) === "\n" && following[0]?.paragraph?.paragraphStyle?.namedStyleType === "NORMAL_TEXT"
  const start = rows[0]?.startIndex ?? (blank ? heading.endIndex : heading.endIndex - 1)
  const end = rows.at(-1) ? rows.at(-1)!.endIndex - 1 : start
  const range = (startIndex: number, endIndex: number) => ({ tabId, startIndex, endIndex })
  if (rows.some(b => b.paragraph!.elements.some(e => !e.textRun)) || /"suggested\w+Ids"|"suggested\w+Changes"/.test(JSON.stringify(rows))) throw Error("List contains embedded content or suggestions")
  // Link-only repairs retain the characters under any comments on the list itself.
  if (rows.length === expected.length && rows.every((b, i) =>
    text(b) === expected[i]!.title + "\n" && (b.paragraph!.bullet!.nestingLevel ?? 0) === expected[i]!.depth)) {
    rows.forEach((b, i) => {
      const row = expected[i]!
      if (!matches(b, row)) requests.push({ updateTextStyle: {
        range: range(b.startIndex, b.endIndex - 1), textStyle: { link: { url: row.url } }, fields: "link",
      } })
    })
    return batch
  }
  for (const anchor of Object.values(commentAnchors ?? {})) {
    if (!anchor.ranges?.length || anchor.ranges.some(r => (r.startIndex ?? 0) < end && (r.endIndex ?? Infinity) > start)) throw Error("Cannot replace commented Contents text")
  }
  if (rows.length) {
    requests.push({ deleteParagraphBullets: { range: range(start, end + 1) } })
    if (end > start) requests.push({ deleteContentRange: { range: range(start, end) } })
  }
  if (!expected.length) return batch
  const prefix = rows.length || blank ? "" : "\n"
  const value = expected.map(r => "\t".repeat(r.depth) + r.title).join("\n")
  requests.push({ insertText: { location: { tabId, index: start }, text: prefix + value } })
  let cursor = start + prefix.length
  const listRange = range(cursor, cursor + value.length)
  if (prefix) requests.push({ updateParagraphStyle: { range: listRange, paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" } })
  for (const row of expected) {
    const titleStart = cursor + row.depth
    requests.push({ updateTextStyle: { range: range(titleStart, titleStart + row.title.length), textStyle: { link: { url: row.url } }, fields: "link" } })
    cursor = titleStart + row.title.length + 1
  }
  requests.push({ createParagraphBullets: { range: listRange, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } })
  return batch
}
