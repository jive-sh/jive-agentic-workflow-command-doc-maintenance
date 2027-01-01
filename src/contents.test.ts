import { describe, expect, test } from "bun:test";
import { activityOfGraph, FileStore, type TaskFile } from "@jive-sh/workflow-platform";
import {
  type CompleteInput,
  type IWorkflowPlatformClient,
  type TakenStep,
  WORKER_DEFAULTS,
  WorkflowPlatformClient,
  workOnce,
} from "@jive-sh/workflow-platform/worker/index.ts";
import { Cause, Effect, Exit, Option, pipe, Schema, Struct } from "effect";
import { workflowNames } from "./generated/workflow-names";
import { commandDocMaintenance, commandDocMaintenanceHourly, workflows } from "./generated/workflows";
import { ContentsDocs, docsConnector, projects, reconcile } from "./index";

test("the organization can install both workflows by name, child first, without model bindings", () => {
  expect(workflowNames).toEqual(["commandDocMaintenance", "commandDocMaintenanceHourly"]);
  expect(workflows.map((workflow) => workflow.name)).toEqual([...workflowNames]);
  expect(workflows[0]).toBe(commandDocMaintenance);
  expect(workflows[1]).toBe(commandDocMaintenanceHourly);
  for (const { graph } of workflows) {
    expect(graph.budgets).toEqual({ agents: 0, cpu: 1 });
    expect(graph).not.toHaveProperty("modelGroups");
    expect(graph).not.toHaveProperty("resources");
    for (const step of graph.steps) expect(step).not.toHaveProperty("modelGroup");
  }
});

test("the only tabs a check may write to are these four of one document", () => {
  const documentId = "1hjTnqlTLdCUDGOZ39RR8h49vixUfOmVLhHpPnJrQk6w";
  expect(projects).toEqual(["t.0", "t.sc2ydnwi1vkm", "t.j9y3q3359c2i", "t.lm3taahtp69z"].map((tabId) => ({ documentId, tabId })));
});

test("the hourly timer waits for all project tab checks before ending", () => {
  const { graph } = commandDocMaintenanceHourly;
  expect(graph.events).toEqual([{ kind: "timer", id: "timer.1.hour", everyMs: 3600000, fields: { projects } }]);
  expect(graph.steps).toMatchObject([{ workflow: { name: commandDocMaintenance.name, each: "projects" }, endStates: ["ended"] }]);
  const hourly = activityOfGraph(graph);
  expect(hourly.inputs).toMatchObject([{ name: "timer", schedule: "Every 1 hour" }]);
  expect(hourly.steps).toMatchObject([{ kind: "subworkflow", workflow: commandDocMaintenance.name, title: "Maintain each project tab" }]);
  expect(hourly.edges.map((edge) => ({ id: edge.id, guard: Option.fromUndefinedOr(edge.guard) }))).toEqual([
    { id: "event.timer.1.hour>step.commandDocMaintenance", guard: Option.some("Hourly Contents check") },
    { id: "step.commandDocMaintenance.ended>end.ended", guard: Option.some("All tab checks finished") },
  ]);
});

test("a project tab uses only the Docs service and routes each outcome to its own queue", () => {
  const { graph } = commandDocMaintenance;
  expect(graph.events).toEqual([{ id: "task", kind: "task" }]);
  expect(graph.steps).toHaveLength(1);
  for (const step of graph.steps) {
    expect(step).toHaveProperty("access", { services: [ContentsDocs.key] });
    expect(step).toHaveProperty("retries", { limit: 3, delayMs: 60000, giveUp: "failed" });
    expect(step.endStates).toEqual(["verified", "failed"]);
  }
  const tab = activityOfGraph(graph);
  expect(tab.inputs).toMatchObject([{ id: "task", name: "enqueue" }]);
  expect(tab.steps).toMatchObject([
    {
      id: "contents",
      kind: "code",
      effects: [
        { op: "action", name: "documents.get" },
        { op: "action", name: "documents.batchUpdate" },
      ],
    },
  ]);
  expect(tab.edges.map((edge) => ({ id: edge.id, guard: Option.fromUndefinedOr(edge.guard) }))).toEqual([
    { id: "event.task>step.contents", guard: Option.some("Project tab queued") },
    { id: "step.contents.verified>end.verified", guard: Option.some("Verified") },
    { id: "step.contents.failed>end.failed", guard: Option.some("Retries exhausted") },
  ]);
});

const target = { documentId: "test", tabId: "project" };
const address = "https://docs.googleapis.com/v1/documents/test";
const url = (id: string) => `https://docs.google.com/document/d/test/edit?tab=${id}`;
const range = (startIndex: number, endIndex: number) => ({ tabId: "project", startIndex, endIndex });

/** A block of a tab's body as Google sends it, once its place in the tab is known. */
type Place = (startIndex: number) => { readonly endIndex: number };

/** The elements of a paragraph that holds one text, such as a list item's linked title. */
const run = (content: string, textStyle: object) => [{ textRun: { content, textStyle } }, { textRun: { content: "\n" } }];
const paragraph =
  ({ length, elements, properties }: { readonly length: number; readonly elements: ReadonlyArray<object>; readonly properties: object }): Place =>
  (startIndex) => ({ startIndex, endIndex: startIndex + length, paragraph: { ...properties, elements } });
const styled = (label: string, namedStyleType: string) =>
  paragraph({ length: label.length + 1, elements: run(label, {}), properties: { paragraphStyle: { namedStyleType } } });
const prose = (label: string) => styled(label, "NORMAL_TEXT");
const heading = styled("Contents", "HEADING_1");

/** A list item that links `tabId` under `title`. Google leaves out the nesting level of an item at the top level. */
const item = (title: string, tabId: string, depth: number) => itemOf({ title, depth, elements: run(title, { link: { url: url(tabId) } }) });
const itemOf = ({ title, depth, elements }: { readonly title: string; readonly depth: number; readonly elements: ReadonlyArray<object> }) =>
  paragraph({
    length: title.length + 1,
    elements,
    properties: { paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, bullet: depth === 0 ? { listId: "list" } : { listId: "list", nestingLevel: depth } },
  });

const childTab = (tabId: string, title: string, childTabs: ReadonlyArray<object>) =>
  childTabs.length === 0 ? { tabProperties: { tabId, title } } : { tabProperties: { tabId, title }, childTabs };

const current = [item("A🐝", "a", 0), item("B", "b", 1)];
const PROJECT = {
  list: [item("Old", "gone", 0)],
  childTabs: [childTab("a", "A🐝", [childTab("b", "B", [])])],
  commentAnchors: { original: { ranges: [{ startIndex: 1, endIndex: 5 }] } },
};

/** The section break every body starts with. Google leaves out its start, which is 0. */
const sectionBreak = { endIndex: 1, sectionBreak: {} };

/** The project tab with these blocks after its section break. */
const tabOf = ({
  blocks,
  childTabs,
  commentAnchors,
}: {
  readonly blocks: ReadonlyArray<Place>;
  readonly childTabs: ReadonlyArray<object>;
  readonly commentAnchors: object;
}) => {
  const placed = blocks.reduce<ReadonlyArray<{ readonly endIndex: number }>>(
    (before, place) => [...before, place(Math.max(...before.map(({ endIndex }) => endIndex)))],
    [sectionBreak],
  );
  return { tabProperties: { title: "Project", tabId: target.tabId }, childTabs, documentTab: { commentAnchors, body: { content: placed } } };
};
const documentWith = (...tabs: ReadonlyArray<object>) => ({ documentId: "test", revisionId: "one", commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED", tabs });

/** The document whose project tab holds `list` between its Contents heading and the prose after it. */
const documentOf = ({ list, ...tab }: { readonly list: ReadonlyArray<Place>; readonly childTabs: ReadonlyArray<object>; readonly commentAnchors: object }) =>
  documentWith(tabOf({ ...tab, blocks: [prose("Keep"), heading, ...list, prose("After")] }));

/** What `documents.batchUpdate` does to the document: whether it takes a batch locked to that revision, and what it holds afterwards. */
type Update = (requiredRevisionId: string) => Effect.Effect<unknown, string>;

const Batch = Schema.Struct({ writeControl: Schema.Struct({ requiredRevisionId: Schema.String }), requests: Schema.Array(Schema.Unknown) });

/** Google Docs as the connection signed for the document `test` reaches it. It records each call. */
const googleDocs = ({ document, update }: { readonly document: unknown; readonly update: Update }) => {
  const state = { document };
  const reads: Array<string> = [];
  const batches: Array<typeof Batch.Type> = [];
  const docs = docsConnector(
    "test",
    {
      *get(address: string) {
        reads.push(address);
        // As JSON, as the connection decodes it.
        return { body: structuredClone(state.document) };
      },
      *send({ method, url: address, body }: { readonly method: string; readonly url: string; readonly body: unknown }) {
        expect({ method, address }).toEqual({ method: "POST", address: "https://docs.googleapis.com/v1/documents/test:batchUpdate" });
        const batch = yield* Schema.decodeUnknownEffect(Batch)(body);
        batches.push(batch);
        state.document = yield* update(batch.writeControl.requiredRevisionId);
        return { body: {} };
      },
    },
    Schema.Unknown,
  );
  const reconcileOnce = () => Effect.runPromiseExit(pipe(reconcile(target), Effect.provideService(ContentsDocs, docs)));
  return { state, docs, reads, batches, reconcileOnce };
};

const neverUpdated: Update = () => Effect.fail("nothing may be written");
/** The requests of the one batch a check sends for this document, whose list is current once it is sent. */
const requestsFor = async (document: unknown) => {
  const { batches, reconcileOnce } = googleDocs({ document, update: () => Effect.succeed(documentOf({ ...PROJECT, list: current })) });
  await reconcileOnce();
  expect(batches).toHaveLength(1);
  return batches.flatMap(({ requests }) => requests);
};
const reasonOf = (exit: Exit.Exit<unknown, unknown>) => Option.map(Exit.getCause(exit), (cause) => Cause.pretty(cause));

describe("a change", () => {
  test("a revision-locked batch touches only the stale rows and links UTF-16 labels before native nesting removes tabs", async () => {
    const { batches, reads, reconcileOnce } = googleDocs({
      document: documentOf(PROJECT),
      update: () => Effect.succeed(documentOf({ ...PROJECT, list: current })),
    });
    expect(await reconcileOnce()).toEqual(Exit.succeed("updated"));
    expect(reads).toEqual(
      Array(2).fill(`${address}?includeTabsContent=true&commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED&suggestionsViewMode=SUGGESTIONS_INLINE`),
    );
    expect(batches).toEqual([
      {
        writeControl: { requiredRevisionId: "one" },
        requests: [
          { deleteParagraphBullets: { range: range(15, 19) } },
          { deleteContentRange: { range: range(15, 18) } },
          { insertText: { location: { tabId: "project", index: 15 }, text: "A🐝\n\tB" } },
          { updateTextStyle: { range: range(15, 18), textStyle: { link: { url: url("a") } }, fields: "link" } },
          { updateTextStyle: { range: range(20, 21), textStyle: { link: { url: url("b") } }, fields: "link" } },
          { createParagraphBullets: { range: range(15, 21), bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
        ],
      },
    ]);
  });

  test("a list that is missing is written on lines of its own after the heading", async () => {
    expect(await requestsFor(documentOf({ ...PROJECT, list: [] }))).toEqual([
      { insertText: { location: { tabId: "project", index: 14 }, text: "\nA🐝\n\tB" } },
      { updateParagraphStyle: { range: range(15, 21), paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" } },
      { updateTextStyle: { range: range(15, 18), textStyle: { link: { url: url("a") } }, fields: "link" } },
      { updateTextStyle: { range: range(20, 21), textStyle: { link: { url: url("b") } }, fields: "link" } },
      { createParagraphBullets: { range: range(15, 21), bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
    ]);
  });

  test("removing the last child and adding the first child keep neighboring prose outside the edited range", async () => {
    expect(await requestsFor(documentOf({ ...PROJECT, childTabs: [] }))).toEqual([
      { deleteParagraphBullets: { range: range(15, 19) } },
      { deleteContentRange: { range: range(15, 18) } },
    ]);
    const blankLine = paragraph({ length: 1, elements: [{ textRun: { content: "\n" } }], properties: { paragraphStyle: { namedStyleType: "NORMAL_TEXT" } } });
    const emptied = googleDocs({ document: documentOf({ ...PROJECT, childTabs: [], list: [blankLine] }), update: neverUpdated });
    expect(await emptied.reconcileOnce()).toEqual(Exit.succeed("current"));
    const added = await requestsFor(documentOf({ ...PROJECT, list: [blankLine] }));
    expect(added[0]).toEqual({ insertText: { location: { tabId: "project", index: 15 }, text: "A🐝\n\tB" } });
  });

  test("a link split over two runs, as Google sends a partly bold title, is current", async () => {
    const link = { link: { url: url("a") } };
    const split = itemOf({
      title: "A🐝",
      depth: 0,
      elements: [
        { textRun: { content: "A", textStyle: { ...link, bold: true } } },
        { textRun: { content: "🐝", textStyle: link } },
        { textRun: { content: "\n" } },
      ],
    });
    const { reconcileOnce } = googleDocs({ document: documentOf({ ...PROJECT, list: [split, item("B", "b", 1)] }), update: neverUpdated });
    expect(await reconcileOnce()).toEqual(Exit.succeed("current"));
  });

  test.each([
    { name: "another tab", textStyle: { link: { url: url("wrong") } } },
    { name: "a bookmark instead of an address", textStyle: { link: { bookmarkId: "x" } } },
    { name: "nothing", textStyle: {} },
  ])("a title that links $name has only its link repaired, under any comment", async ({ textStyle }) => {
    const wrong = itemOf({ title: "A🐝", depth: 0, elements: run("A🐝", textStyle) });
    const commented = { inside: { ranges: [{ startIndex: 15, endIndex: 17 }] } };
    expect(await requestsFor(documentOf({ ...PROJECT, list: [wrong, item("B", "b", 1)], commentAnchors: commented }))).toEqual([
      { updateTextStyle: { range: range(15, 18), textStyle: { link: { url: url("a") } }, fields: "link" } },
    ]);
  });
});

/** The organization's server with one stored task to take. It records what its run reports, as it is sent. */
class Organization implements IWorkflowPlatformClient {
  readonly completed: Array<Omit<CompleteInput, "measurements">> = [];
  readonly failures: Array<string> = [];
  constructor(private readonly taken: TakenStep) {}
  *budgets() {
    return Option.none();
  }
  *takeNext() {
    return Option.some(this.taken);
  }
  *complete(input: CompleteInput) {
    this.completed.push(Struct.omit(input, ["measurements"]));
    return Option.none();
  }
  *fail(input: { readonly error: string }) {
    this.failures.push(input.error);
  }
  *heartbeat() {
    return Option.none();
  }
  *findTasks() {
    return [];
  }
  heartbeatTarget() {
    return Option.none();
  }
  commentCalls() {
    return Option.none();
  }
  resourceCalls() {
    return Option.none();
  }
}
/** The step keeps no file. */
class NoFiles implements FileStore.IFileStore {
  *write(input: { readonly name: string }): Effect.fn.Return<TaskFile, FileStore.FileStoreError> {
    return yield* Effect.fail(new FileStore.FileStoreError({ file: input.name, cause: "unused" }));
  }
  *read(file: TaskFile): Effect.fn.Return<Uint8Array, FileStore.FileStoreError> {
    return yield* Effect.fail(new FileStore.FileStoreError({ file: file.name, cause: "unused" }));
  }
}
const storedFields = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
/** Has the platform's own worker take a task with these fields, given as the JSON the organization stores, at the one step. */
const workOn = async ({ fields, docs }: { readonly fields: string; readonly docs: typeof ContentsDocs.Service }) => {
  const organization = new Organization({
    run: "run1",
    workflow: commandDocMaintenance.name,
    step: "contents",
    task: { id: "1", fields: storedFields(fields), files: [], notes: [] },
    maybeLastFingerprint: Option.none(),
    maybeModelResource: Option.none(),
    maybeModelChoice: Option.none(),
    maybeAffinityBranch: Option.none(),
    maybeResources: Option.none(),
  });
  await Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [commandDocMaintenance], leaseMs: 60_000 })),
      Effect.provideService(ContentsDocs, docs),
      Effect.provideService(WorkflowPlatformClient, organization),
      Effect.provideService(FileStore.FileStore, new NoFiles()),
    ),
  );
  return organization;
};

describe("the saved list", () => {
  const saved = (list: ReadonlyArray<Place>) => ({ ...documentOf({ ...PROJECT, list }), revisionId: "saved" });

  test("a changed run verifies a fresh read and a current run skips the write", async () => {
    const google = googleDocs({ document: documentOf(PROJECT), update: () => Effect.succeed(saved(current)) });
    expect(await google.reconcileOnce()).toEqual(Exit.succeed("updated"));
    expect(google.reads).toHaveLength(2);
    expect(await google.reconcileOnce()).toEqual(Exit.succeed("current"));
    expect(google.batches).toHaveLength(1);
  });

  test("a revision conflict retries from new data and a lost acknowledgement replays without writing", async () => {
    const google = googleDocs({
      document: documentOf(PROJECT),
      update: (requiredRevisionId) => {
        if (requiredRevisionId === "one") {
          google.state.document = { ...documentOf(PROJECT), revisionId: "concurrent" };
          return Effect.fail("revision conflict");
        }
        google.state.document = saved(current);
        return Effect.fail("connection closed after commit");
      },
    });
    expect(reasonOf(await google.reconcileOnce())).toEqual(Option.some(expect.stringContaining("revision conflict")));
    expect(reasonOf(await google.reconcileOnce())).toEqual(Option.some(expect.stringContaining("connection closed")));
    expect(await google.reconcileOnce()).toEqual(Exit.succeed("current"));
    expect(google.batches.map(({ writeControl }) => writeControl.requiredRevisionId)).toEqual(["one", "concurrent"]);
  });

  test("verification catches incorrect saved nesting", async () => {
    const { reconcileOnce } = googleDocs({ document: documentOf(PROJECT), update: () => Effect.succeed(saved([item("A🐝", "a", 0), item("B", "b", 0)])) });
    expect(reasonOf(await reconcileOnce())).toEqual(Option.some(expect.stringContaining("Saved Contents differ from the live tab tree")));
  });

  test.each([
    { note: "updated", document: documentOf(PROJECT) },
    { note: "current", document: documentOf({ ...PROJECT, list: current }) },
  ])("a stored task is reported verified, with the note $note and no change to its fields", async ({ note, document }) => {
    const { docs } = googleDocs({ document, update: () => Effect.succeed(saved(current)) });
    const { completed, failures } = await workOn({ fields: '{"documentId":"test","tabId":"project"}', docs });
    expect(failures).toEqual([]);
    expect(completed).toStrictEqual([{ run: "run1", workflow: "commandDocMaintenance", endState: "verified", note }]);
  });

  test("a check that can't be made fails its run, so the task is tried again, and nothing is written", async () => {
    const { docs, batches } = googleDocs({ document: documentOf({ ...PROJECT, childTabs: [childTab("a", "", [])] }), update: neverUpdated });
    const { completed, failures } = await workOn({ fields: '{"documentId":"test","tabId":"project"}', docs });
    expect(completed).toEqual([]);
    expect(failures).toEqual([expect.stringContaining("Unrepresentable child tab")]);
    expect(batches).toEqual([]);
  });

  test.each([
    { fields: '{"documentId":"","tabId":"project"}', missing: "documentId" },
    { fields: '{"documentId":"test","tabId":""}', missing: "tabId" },
    { fields: '{"documentId":"test"}', missing: "tabId" },
    { fields: "{}", missing: "documentId" },
  ])("a stored task of $fields is refused for its $missing, and reads no document", async ({ fields, missing }) => {
    const { docs, reads } = googleDocs({ document: documentOf(PROJECT), update: neverUpdated });
    const { completed, failures } = await workOn({ fields, docs });
    expect(completed).toEqual([]);
    expect(failures).toEqual([expect.stringContaining(`["${missing}"]`)]);
    expect(reads).toEqual([]);
  });
});

describe("what a check refuses to change", () => {
  test("a connection reads and writes only the document it was signed for", async () => {
    const { docs, reads, batches } = googleDocs({ document: documentOf(PROJECT), update: neverUpdated });
    const batch = { writeControl: { requiredRevisionId: "one" }, requests: [{ deleteContentRange: {} }] };
    for (const other of ["other", "", "test/", "TEST"]) {
      expect(await Effect.runPromise(Effect.flip(docs.read(other)))).toBe("Doc outside this connection");
      expect(await Effect.runPromise(Effect.flip(docs.write(other, batch)))).toBe("Doc outside this connection");
    }
    expect(reads).toEqual([]);
    expect(batches).toEqual([]);
  });

  const complete = documentOf(PROJECT);
  const deepTabs = (levels: number): ReadonlyArray<object> => (levels === 0 ? [] : [childTab(`t${levels}`, `T${levels}`, deepTabs(levels - 1))]);
  const commented = (ranges: ReadonlyArray<object>) => documentOf({ ...PROJECT, commentAnchors: { one: { ranges } } });
  const oldItem = (extra: object) =>
    itemOf({ title: "Old", depth: 0, elements: [{ textRun: { content: "Old", textStyle: {}, ...extra } }, { textRun: { content: "\n" } }] });
  test.each<{ readonly name: string; readonly document: unknown; readonly reason: string }>([
    { name: "another document's response", document: { ...complete, documentId: "other" }, reason: "Incomplete Docs response" },
    { name: "a response without the document's ID", document: Struct.omit(complete, ["documentId"]), reason: "Incomplete Docs response" },
    { name: "a response without a revision, as a reader gets it", document: Struct.omit(complete, ["revisionId"]), reason: "Incomplete Docs response" },
    { name: "an empty revision", document: { ...complete, revisionId: "" }, reason: "Incomplete Docs response" },
    { name: "a response without its comments", document: { ...complete, commentsViewMode: "COMMENTS_VIEW_MODE_OMITTED" }, reason: "Incomplete Docs response" },
    { name: "a response that doesn't say whether it has comments", document: Struct.omit(complete, ["commentsViewMode"]), reason: "Incomplete Docs response" },
    { name: "a document without the project tab", document: documentWith(childTab("a", "A", [])), reason: "Missing project tab" },
    {
      name: "a project tab that is another tab's child",
      document: documentWith({ ...childTab("a", "A", []), childTabs: complete.tabs }),
      reason: "Missing project tab",
    },
    { name: "a project tab without content", document: documentWith(childTab("project", "Project", [])), reason: "Missing project tab" },
    {
      name: "a tab without a Contents heading",
      document: documentWith(tabOf({ ...PROJECT, blocks: [prose("Contents"), ...PROJECT.list] })),
      reason: "Cannot identify a unique Contents heading",
    },
    {
      name: "a tab with two Contents headings",
      document: documentWith(tabOf({ ...PROJECT, blocks: [heading, ...PROJECT.list, heading] })),
      reason: "Cannot identify a unique Contents heading",
    },
    {
      name: "a child tab without a title",
      document: documentOf({ ...PROJECT, childTabs: [{ tabProperties: { tabId: "a" } }] }),
      reason: "Unrepresentable child tab",
    },
    { name: "a child tab with an empty title", document: documentOf({ ...PROJECT, childTabs: [childTab("a", "", [])] }), reason: "Unrepresentable child tab" },
    {
      name: "a child tab without an ID",
      document: documentOf({ ...PROJECT, childTabs: [{ tabProperties: { title: "A" } }] }),
      reason: "Unrepresentable child tab",
    },
    { name: "a child tab with an empty ID", document: documentOf({ ...PROJECT, childTabs: [childTab("", "A", [])] }), reason: "Unrepresentable child tab" },
    {
      name: "a line break in a child tab's title",
      document: documentOf({ ...PROJECT, childTabs: [childTab("a", "A\nB", [])] }),
      reason: "Unrepresentable child tab",
    },
    { name: "a tenth level of child tabs", document: documentOf({ ...PROJECT, childTabs: deepTabs(10) }), reason: "Unrepresentable child tab" },
    {
      name: "an image in the list",
      document: documentOf({
        ...PROJECT,
        list: [itemOf({ title: "Old", depth: 0, elements: [{ inlineObjectElement: { inlineObjectId: "x" } }, ...run("Old", {})] })],
      }),
      reason: "List contains embedded content or suggestions",
    },
    {
      name: "a suggested insertion in the list",
      document: documentOf({ ...PROJECT, list: [oldItem({ suggestedInsertionIds: ["s"] })] }),
      reason: "List contains embedded content or suggestions",
    },
    {
      name: "a suggested deletion in the list",
      document: documentOf({ ...PROJECT, list: [oldItem({ suggestedDeletionIds: ["s"] })] }),
      reason: "List contains embedded content or suggestions",
    },
    {
      name: "a suggested style in the list",
      document: documentOf({ ...PROJECT, list: [oldItem({ suggestedTextStyleChanges: { s: {} } })] }),
      reason: "List contains embedded content or suggestions",
    },
    { name: "a comment over the list", document: commented([{ startIndex: 15, endIndex: 17 }]), reason: "Cannot replace commented Contents text" },
    { name: "a comment that ends inside the list", document: commented([{ startIndex: 2, endIndex: 16 }]), reason: "Cannot replace commented Contents text" },
    { name: "a comment whose start Google leaves out", document: commented([{ endIndex: 16 }]), reason: "Cannot replace commented Contents text" },
    { name: "a comment whose end Google leaves out", document: commented([{ startIndex: 2 }]), reason: "Cannot replace commented Contents text" },
    {
      name: "a second range over the list",
      document: commented([
        { startIndex: 1, endIndex: 5 },
        { startIndex: 15, endIndex: 17 },
      ]),
      reason: "Cannot replace commented Contents text",
    },
    { name: "a comment at no range", document: commented([]), reason: "Cannot replace commented Contents text" },
    {
      name: "a comment that names no ranges",
      document: documentOf({ ...PROJECT, commentAnchors: { one: {} } }),
      reason: "Cannot replace commented Contents text",
    },
  ])("$name", async ({ document, reason }) => {
    const { batches, reads, reconcileOnce } = googleDocs({ document, update: neverUpdated });
    expect(reasonOf(await reconcileOnce())).toEqual(Option.some(expect.stringContaining(reason)));
    expect(reads).toHaveLength(1);
    expect(batches).toEqual([]);
  });

  test("a comment beside the list, a ninth level of child tabs and a tab nobody commented are no obstacle", async () => {
    expect(
      await requestsFor(
        commented([
          { startIndex: 1, endIndex: 15 },
          { startIndex: 18, endIndex: 24 },
        ]),
      ),
    ).toHaveLength(6);
    expect(await requestsFor(documentOf({ ...PROJECT, childTabs: deepTabs(9) }))).toHaveLength(13);
    const { documentTab, ...tab } = tabOf({ ...PROJECT, blocks: [prose("Keep"), heading, ...PROJECT.list, prose("After")] });
    expect(await requestsFor(documentWith({ ...tab, documentTab: Struct.omit(documentTab, ["commentAnchors"]) }))).toHaveLength(6);
  });
});
