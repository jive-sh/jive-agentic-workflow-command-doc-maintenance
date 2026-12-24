import { expect, test } from "bun:test"
import { Effect } from "effect"
import { plan, type Document } from "./contents"
import { ContentsDocs, projects, reconcile } from "./index"
import { activityOfGraph } from "@jive-sh/workflow-platform"
import { workflowNames } from "./generated/workflow-names"
import { commandDocMaintenance, commandDocMaintenanceHourly, workflows } from "./generated/workflows"

test("the organization can install both workflows by name, child first, without model bindings", () => {
  expect(workflowNames).toEqual(["commandDocMaintenance", "commandDocMaintenanceHourly"])
  expect(workflows.map(workflow => workflow.name)).toEqual([...workflowNames])
  expect(workflows[0]).toBe(commandDocMaintenance)
  expect(workflows[1]).toBe(commandDocMaintenanceHourly)
  for (const { graph } of workflows) {
    expect(graph.budgets).toEqual({ agents: 0, cpu: 1 })
    expect(graph.modelGroups).toBeUndefined()
    expect(graph.resources).toBeUndefined()
    for (const step of graph.steps) expect(step.modelGroup).toBeUndefined()
  }
})

test("the hourly timer waits for all project tab checks before ending", () => {
  const { graph } = commandDocMaintenanceHourly
  expect(graph.events).toEqual([{ kind: "timer", id: "timer.1.hour", everyMs: 3600000, fields: { projects } }])
  expect(graph.steps[0]?.workflow).toEqual({ name: commandDocMaintenance.name, each: "projects" })
  expect(graph.steps[0]?.endStates).toEqual(["ended"])
  const hourly = activityOfGraph(graph)
  expect(hourly.inputs).toMatchObject([{ name: "timer", schedule: "Every 1 hour" }])
  expect(hourly.steps).toMatchObject([{ kind: "subworkflow", workflow: commandDocMaintenance.name, title: "Maintain each project tab" }])
  expect(hourly.edges.map(edge => [edge.id, edge.guard])).toEqual([
    ["event.timer.1.hour>step.commandDocMaintenance", "Hourly Contents check"],
    ["step.commandDocMaintenance.ended>end.ended", "All tab checks finished"],
  ])
})

test("a project tab uses only the Docs service and routes each outcome to its own queue", () => {
  const { graph } = commandDocMaintenance
  expect(graph.events).toEqual([{ id: "task", kind: "task" }])
  expect(graph.steps[0]?.access).toEqual({ services: [ContentsDocs.key] })
  expect(graph.steps[0]?.retries).toEqual({ limit: 3, delayMs: 60000, giveUp: "failed" })
  expect(graph.steps[0]?.endStates).toEqual(["verified", "failed"])
  const tab = activityOfGraph(graph)
  expect(tab.inputs).toMatchObject([{ id: "task", name: "enqueue" }])
  expect(tab.steps).toMatchObject([{ id: "contents", kind: "code" }])
  expect(tab.steps[0]?.effects?.map(effect => effect.op === "action" && effect.name)).toEqual(["documents.get", "documents.batchUpdate"])
  expect(tab.edges.map(edge => [edge.id, edge.guard])).toEqual([
    ["event.task>step.contents", "Project tab queued"],
    ["step.contents.verified>end.verified", "Verified"],
    ["step.contents.failed>end.failed", "Retries exhausted"],
  ])
})

const target = { documentId: "test", tabId: "project" }
const url = (id: string) => `https://docs.google.com/document/d/test/edit?tab=${id}`
const child = { tabProperties: { tabId: "a", title: "A🐝" }, childTabs: [{ tabProperties: { tabId: "b", title: "B" } }] }
function fixture(current = false): Document {
  let cursor = 1
  const paragraph = (label: string, style = "NORMAL_TEXT", bullet?: { listId: string; nestingLevel: number }, link?: string) => ({
    startIndex: cursor, endIndex: cursor += label.length + 1,
    paragraph: { paragraphStyle: { namedStyleType: style }, bullet, elements: [
      { textRun: { content: label, textStyle: link ? { link: { url: link } } : {} } }, { textRun: { content: "\n" } },
    ] },
  })
  const item = (s: string, depth: number, id: string) => paragraph(s, "NORMAL_TEXT", { listId: "list", nestingLevel: depth }, url(id))
  return { ...target, revisionId: "one", commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED", tabs: [{
    tabProperties: { title: "Project", tabId: target.tabId }, childTabs: [child], documentTab: {
      commentAnchors: { original: { ranges: [{ startIndex: 1, endIndex: 5 }] } },
      body: { content: [paragraph("Keep"), paragraph("Contents", "HEADING_1"),
        ...(current ? [item("A🐝", 0, "a"), item("B", 1, "b")] : [item("Old", 0, "gone")]), paragraph("After")] },
    },
  }] }
}

test("revision-locked batch touches only the stale rows and links UTF-16 labels before native nesting removes tabs", () => {
  const range = (startIndex: number, endIndex: number) => ({ tabId: "project", startIndex, endIndex })
  expect(plan(fixture(), target)).toEqual({ writeControl: { requiredRevisionId: "one" }, requests: [
    { deleteParagraphBullets: { range: range(15, 19) } },
    { deleteContentRange: { range: range(15, 18) } },
    { insertText: { location: { tabId: "project", index: 15 }, text: "A🐝\n\tB" } },
    { updateTextStyle: { range: range(15, 18), textStyle: { link: { url: url("a") } }, fields: "link" } },
    { updateTextStyle: { range: range(20, 21), textStyle: { link: { url: url("b") } }, fields: "link" } },
    { createParagraphBullets: { range: range(15, 21), bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
  ] })
})

function store() {
  let doc = fixture()
  let reads = 0
  const writes: string[] = []
  let conflict = false
  let corrupt = false
  let lostResponse = false
  const run = () => Effect.runPromise(reconcile(target).pipe(Effect.provideService(ContentsDocs, {
    read: () => Effect.sync(() => { reads++; return structuredClone(doc) }),
    write: (_, batch) => Effect.try(() => {
      const rev = batch.writeControl.requiredRevisionId
      writes.push(rev)
      if (conflict) { conflict = false; doc.revisionId = "concurrent" }
      if (rev !== doc.revisionId) throw Error("revision conflict")
      doc = fixture(true)
      doc.revisionId = "saved"
      if (corrupt) doc.tabs[0]!.documentTab!.body.content[3]!.paragraph!.bullet!.nestingLevel = 0
      if (lostResponse) throw Error("connection closed after commit")
    }),
  })))
  return { run, writes, reads: () => reads, conflict: () => { conflict = true }, corrupt: () => { corrupt = true }, lose: () => { lostResponse = true } }
}

test("changed run verifies a fresh read and a current run skips the write", async () => {
  const s = store()
  expect(await s.run()).toBe("updated")
  expect(s.reads()).toBe(2)
  expect(await s.run()).toBe("current")
  expect(s.writes).toEqual(["one"])
})
test("revision conflict retries from new data and a lost acknowledgement replays without writing", async () => {
  const s = store()
  s.conflict()
  await expect(s.run()).rejects.toThrow()
  s.lose()
  await expect(s.run()).rejects.toThrow()
  expect(await s.run()).toBe("current")
  expect(s.writes).toEqual(["one", "concurrent"])
})
test("verification catches incorrect saved nesting", async () => {
  const s = store()
  s.corrupt()
  await expect(s.run()).rejects.toThrow("Saved Contents")
})
test("commented rows allow in-place link repair and block destructive replacement", () => {
  const d = fixture(true)
  const tab = d.tabs[0]!.documentTab!
  tab.commentAnchors!['inside'] = { ranges: [{ startIndex: 15, endIndex: 17 }] }
  tab.body.content[2]!.paragraph!.elements[0]!.textRun!.textStyle!.link!.url = url("wrong")
  expect(plan(d, target).requests).toEqual([{ updateTextStyle: { range: { tabId: target.tabId, startIndex: 15, endIndex: 18 }, fields: "link", textStyle: { link: { url: url("a") } } } }])
  tab.body.content[2]!.paragraph!.bullet!.nestingLevel = 2
  expect(() => plan(d, target)).toThrow("commented")
})

test("removing the last child and adding the first child keep neighboring prose outside the edited range", () => {
  const d = fixture()
  const tab = d.tabs[0]!
  tab.childTabs = []
  const removed = plan(d, target).requests
  expect(removed).toHaveLength(2)
  expect(removed[1]).toEqual({ deleteContentRange: { range: { tabId: target.tabId, startIndex: 15, endIndex: 18 } } })
  const blank = tab.documentTab!.body.content[2]!
  blank.paragraph = { paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, elements: [{ textRun: { content: "\n" } }] }
  blank.endIndex = blank.startIndex + 1
  expect(plan(d, target).requests).toEqual([])
  tab.childTabs = [child]
  expect(plan(d, target).requests[0]).toEqual({ insertText: { location: { tabId: target.tabId, index: 15 }, text: "A🐝\n\tB" } })
})
