import { describe, expect, test } from "bun:test";
import { activityOfGraph, FileStore, Resources, type TaskFile } from "@jive-sh/workflow-platform";
import {
  type CompleteInput,
  type IResourceCalls,
  type IWorkflowPlatformClient,
  type TakenStep,
  WORKER_DEFAULTS,
  WorkflowPlatformClient,
  workOnce,
} from "@jive-sh/workflow-platform/worker/index.ts";
import { Array as Arr, Cause, Effect, Exit, Option, pipe, Schema, Struct } from "effect";
import { workflowNames } from "./generated/workflow-names";
import { commandDocMaintenance, commandDocMaintenanceHourly, workflows } from "./generated/workflows";
import { reconcile, withProjectTabs, WRITE_ATTEMPTS } from "./index";

test("the organization can install both workflows by name, child first, without model bindings", () => {
  expect(workflowNames).toEqual(["commandDocMaintenance", "commandDocMaintenanceHourly"]);
  expect(workflows.map((workflow) => workflow.name)).toEqual([...workflowNames]);
  expect(Arr.get(workflows, 0)).toEqual(Option.some(commandDocMaintenance));
  expect(Arr.get(workflows, 1)).toEqual(Option.some(commandDocMaintenanceHourly));
  for (const { graph } of workflows) {
    expect(graph.budgets).toEqual({ agents: 0, cpu: 1 });
    expect(graph).not.toHaveProperty("modelGroups");
    for (const step of graph.steps) expect(step).not.toHaveProperty("modelGroup");
  }
});

test("a project tab's workflow depends on one document, read and written, and names no document of its own", () => {
  expect(Option.fromUndefinedOr(commandDocMaintenance.graph.resources)).toEqual(
    Option.some({ document: { provider: "document", type: "document", permissions: ["read", "write"] } }),
  );
  expect(commandDocMaintenanceHourly.graph).not.toHaveProperty("resources");
  expect(JSON.stringify(workflows.map(({ graph }) => graph))).not.toMatch(/google|docs\.google|1hjTnq/i);
});

const turnOf = (graph: typeof commandDocMaintenanceHourly.graph) => graph.events.filter((event) => event.kind === "timer");

describe("the tabs an hourly turn checks", () => {
  test("the package names none, so an organization that names none checks none", () => {
    expect(turnOf(commandDocMaintenanceHourly.graph)).toEqual([{ kind: "timer", id: "timer.1.hour", everyMs: 3600000, fields: { projects: [] } }]);
  });

  test("the organization names them, and only the timer's turn changes", () => {
    const tabs = ["t.0", "t.sc2ydnwi1vkm", "t.qfz53dilnlem"];
    const named = withProjectTabs(commandDocMaintenanceHourly, { tabs });
    expect(turnOf(named.graph)).toEqual([{ kind: "timer", id: "timer.1.hour", everyMs: 3600000, fields: { projects: tabs.map((tabId) => ({ tabId })) } }]);
    expect(Struct.omit(named.graph, ["events"])).toEqual(Struct.omit(commandDocMaintenanceHourly.graph, ["events"]));
    expect(named.name).toBe(commandDocMaintenanceHourly.name);
    expect(Arr.head(turnOf(commandDocMaintenanceHourly.graph))).toEqual(
      Option.some({ kind: "timer", id: "timer.1.hour", everyMs: 3600000, fields: { projects: [] } }),
    );
  });

  test.each([
    { name: "an empty tab", tabs: ["t.0", ""] },
    { name: "a tab named twice", tabs: ["t.0", "t.0"] },
  ])("a list with $name is refused where the organization declares it", ({ tabs }) => {
    expect(() => withProjectTabs(commandDocMaintenanceHourly, { tabs })).toThrow();
  });

  test("the hourly timer waits for all project tab checks before ending", () => {
    const { graph } = commandDocMaintenanceHourly;
    expect(graph.steps).toMatchObject([{ workflow: { name: commandDocMaintenance.name, each: "projects" }, endStates: ["ended"] }]);
    const hourly = activityOfGraph(graph);
    expect(hourly.inputs).toMatchObject([{ name: "timer", schedule: "Every 1 hour" }]);
    expect(hourly.edges.map((edge) => ({ id: edge.id, guard: Option.fromUndefinedOr(edge.guard) }))).toEqual([
      { id: "event.timer.1.hour>step.commandDocMaintenance", guard: Option.some("Hourly Contents check") },
      { id: "step.commandDocMaintenance.ended>end.ended", guard: Option.some("All tab checks finished") },
    ]);
  });
});

test("a project tab's step reaches the document through Resources only, and routes each outcome to its own queue", () => {
  const { graph } = commandDocMaintenance;
  expect(graph.events).toEqual([{ id: "task", kind: "task" }]);
  expect(graph.steps).toHaveLength(1);
  for (const step of graph.steps) {
    expect(step).toHaveProperty("access", { services: [Resources.Resources.key], resources: ["document"] });
    expect(step).toHaveProperty("retries", { limit: 3, delayMs: 60000, giveUp: "failed" });
    expect(step.endStates).toEqual(["verified", "failed"]);
  }
  const tab = activityOfGraph(graph);
  expect(tab.steps).toMatchObject([
    {
      id: "contents",
      kind: "code",
      effects: [
        { op: "action", resource: "document", name: "documents.readOutline" },
        { op: "action", resource: "document", name: "documents.readSectionList" },
        { op: "action", resource: "document", name: "documents.replaceSectionList" },
      ],
    },
  ]);
  expect(tab.edges.map((edge) => ({ id: edge.id, guard: Option.fromUndefinedOr(edge.guard) }))).toEqual([
    { id: "event.task>step.contents", guard: Option.some("Project tab queued") },
    { id: "step.contents.verified>end.verified", guard: Option.some("Verified") },
    { id: "step.contents.failed>end.failed", guard: Option.some("Retries exhausted") },
  ]);
});

const url = (id: string) => `https://host.example/doc?tab=${id}`;
interface HostItem {
  readonly label: string;
  readonly link: string;
  readonly level: number;
  readonly commented: boolean;
  readonly suggested: boolean;
  readonly embedded: boolean;
}
const hostItem = (label: string, id: string, level: number): HostItem => ({ label, link: url(id), level, commented: false, suggested: false, embedded: false });
const PROJECT_TAB = { id: "project", title: "Project", url: url("project"), depth: 0 };
const TAB_A = { id: "a", title: "A", url: url("a"), depth: 1 };
const TABS = [PROJECT_TAB, TAB_A, { id: "b", title: "B", url: url("b"), depth: 2 }, { id: "next", title: "Next project", url: url("next"), depth: 0 }];
const ITEM_A = hostItem("A", "a", 0);
const CURRENT = [ITEM_A, hostItem("B", "b", 1)];
const WANTED = [
  { label: "A", link: url("a"), level: 0 },
  { label: "B", link: url("b"), level: 1 },
];

const Item = Schema.Struct({ label: Schema.String, link: Schema.String, level: Schema.Number });
const Replacing = Schema.Struct({ ifRevision: Schema.String, items: Schema.Array(Item) });

interface Call {
  readonly resource: string;
  readonly function: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * A document host as a document connector answers for it, behind the platform's `Resources`: one document, at a
 * revision, whose Contents list `replace` changes. It records each call.
 */
class FakeHost implements Resources.IResources {
  calls: Array<Call> = [];
  revision = "r1";
  tabs: ReadonlyArray<object> = TABS;
  items: ReadonlyArray<HostItem> = [hostItem("Old", "gone", 0)];
  /** The revision a section read answers with, when it differs from the outline's. */
  maybeSectionRevision: Option.Option<string> = Option.none();
  /** Whether the host gives the connected account no revision, as Google Docs does a reader: null on the wire. */
  givesNoRevision = false;
  /** What a replacement answers; by default it saves what it was given, at the next revision. */
  replace: (items: ReadonlyArray<(typeof WANTED)[number]>) => object = (items) => {
    this.items = items.map((item) => ({ ...item, commented: false, suggested: false, embedded: false }));
    this.revision = `${this.revision}+`;
    return { status: "replaced", revision: this.revision };
  };

  *call(input: Parameters<Resources.IResources["call"]>[0]) {
    this.calls.push({ resource: input.resource, function: input.function, args: input.args });
    if (input.module !== "documents") return { status: "refused", reason: "no such module" };
    switch (input.function) {
      case "readOutline":
        return { status: "read", revision: this.revisionAnswer(this.revision), tabs: this.tabs };
      case "readSectionList":
        return { status: "read", revision: this.revisionAnswer(Option.getOrElse(this.maybeSectionRevision, () => this.revision)), items: this.items };
      case "replaceSectionList": {
        const { ifRevision, items } = Schema.decodeUnknownSync(Replacing)(input.args);
        if (ifRevision !== this.revision) return { status: "conflict" };
        return this.replace(items);
      }
      default:
        return { status: "refused", reason: "no such function" };
    }
  }

  private revisionAnswer(revision: string): unknown {
    return this.givesNoRevision ? JSON.parse("null") : revision;
  }

  writes(): ReadonlyArray<Call> {
    return this.calls.filter((call) => call.function === "replaceSectionList");
  }
}

const CONTENTS = { text: "Contents", level: 1 };
const reconcileOn = (host: FakeHost, tabId = "project") => Effect.runPromiseExit(pipe(reconcile({ tabId }), Effect.provideService(Resources.Resources, host)));
const reasonOf = (exit: Exit.Exit<unknown, unknown>) => Option.map(Exit.getCause(exit), (cause) => Cause.pretty(cause));

describe("a check", () => {
  test("writes nothing when the list already matches the tab tree", async () => {
    const host = new FakeHost();
    host.items = CURRENT;
    expect(await reconcileOn(host)).toEqual(Exit.succeed("current"));
    expect(host.writes()).toEqual([]);
  });

  test("replaces a stale list with each tab inside the project tab, depth first, at the revision it read, then verifies it", async () => {
    const host = new FakeHost();
    expect(await reconcileOn(host)).toEqual(Exit.succeed("updated"));
    expect(host.writes()).toEqual([
      { resource: "document", function: "replaceSectionList", args: { tab: "project", heading: CONTENTS, ifRevision: "r1", items: WANTED } },
    ]);
    // Read, write, and read again to verify.
    expect(host.calls.map((call) => call.function)).toEqual(["readOutline", "readSectionList", "replaceSectionList", "readOutline", "readSectionList"]);
    expect(await reconcileOn(host)).toEqual(Exit.succeed("current"));
    expect(host.writes()).toHaveLength(1);
  });

  test("an item with embedded content never counts as matching", async () => {
    const host = new FakeHost();
    host.items = [{ ...ITEM_A, embedded: true }, hostItem("B", "b", 1)];
    expect(await reconcileOn(host)).toEqual(Exit.succeed("updated"));
    expect(host.writes()).toHaveLength(1);
  });

  test("a write refused because the document changed is read again and written at the new revision", async () => {
    const host = new FakeHost();
    const save = host.replace;
    let refused = 0;
    host.replace = (items) => {
      if (refused === 0) {
        refused++;
        host.revision = "r2";
        return { status: "conflict" };
      }
      return save(items);
    };
    expect(await reconcileOn(host)).toEqual(Exit.succeed("updated"));
    expect(host.writes().map(({ args }) => args["ifRevision"])).toEqual(["r1", "r2"]);
    expect(host.calls.filter((call) => call.function === "readOutline")).toHaveLength(3);
  });

  test("a list and tree read at different revisions are read again before anything is written", async () => {
    const host = new FakeHost();
    host.maybeSectionRevision = Option.some("r0");
    const exit = await reconcileOn(host);
    expect(reasonOf(exit)).toEqual(Option.some(expect.stringContaining(`The document changed before each of ${WRITE_ATTEMPTS} writes`)));
    expect(host.writes()).toEqual([]);
    expect(host.calls.filter((call) => call.function === "readOutline")).toHaveLength(WRITE_ATTEMPTS);
  });

  test(`a document that keeps changing fails after ${WRITE_ATTEMPTS} writes, so the platform tries again later`, async () => {
    const host = new FakeHost();
    host.replace = () => {
      host.revision = `${host.revision}*`;
      return { status: "conflict" };
    };
    expect(reasonOf(await reconcileOn(host))).toEqual(Option.some(expect.stringContaining("nothing was written")));
    expect(host.writes()).toHaveLength(WRITE_ATTEMPTS);
  });

  test("text someone commented on or has a pending suggestion is never deleted: the step stops and says why", async () => {
    const host = new FakeHost();
    host.replace = () => ({ status: "protected", reason: "someone commented on text of the list, which Jive never deletes" });
    expect(reasonOf(await reconcileOn(host))).toEqual(Option.some(expect.stringContaining("someone commented on text of the list")));
    expect(host.writes()).toHaveLength(1);
    expect(host.calls.map((call) => call.function)).toEqual(["readOutline", "readSectionList", "replaceSectionList"]);
  });

  test.each([
    { name: "a label", saved: [hostItem("A!", "a", 0), hostItem("B", "b", 1)] },
    { name: "a link", saved: [hostItem("A", "wrong", 0), hostItem("B", "b", 1)] },
    { name: "a level", saved: [hostItem("A", "a", 0), hostItem("B", "b", 0)] },
    { name: "a missing item", saved: [hostItem("A", "a", 0)] },
  ])("verification after a write catches $name that was saved wrong", async ({ saved }) => {
    const host = new FakeHost();
    host.replace = () => {
      host.items = saved;
      host.revision = "r2";
      return { status: "replaced", revision: "r2" };
    };
    expect(reasonOf(await reconcileOn(host))).toEqual(Option.some(expect.stringContaining("Saved Contents differ from the live tab tree")));
  });

  test.each([
    { name: "a project tab that isn't there", tabs: TABS.slice(1), reason: "Missing project tab" },
    { name: "a child tab without a title", tabs: [PROJECT_TAB, { ...TAB_A, title: "" }], reason: "Unrepresentable child tab a" },
    { name: "a line break in a child tab's title", tabs: [PROJECT_TAB, { ...TAB_A, title: "A\nB" }], reason: "Unrepresentable child tab a" },
  ])("$name is refused, and nothing is written", async ({ tabs, reason }) => {
    const host = new FakeHost();
    host.tabs = tabs;
    expect(reasonOf(await reconcileOn(host))).toEqual(Option.some(expect.stringContaining(reason)));
    expect(host.writes()).toEqual([]);
  });

  test("a document the host gives no revision is never written", async () => {
    const host = new FakeHost();
    host.givesNoRevision = true;
    expect(reasonOf(await reconcileOn(host))).toEqual(Option.some(expect.stringContaining("no revision")));
    expect(host.writes()).toEqual([]);
  });
});

/** The organization's server with one stored task to take. It records what its run reports and every resource call, as the run makes it. */
class Organization implements IWorkflowPlatformClient {
  readonly completed: Array<Omit<CompleteInput, "measurements">> = [];
  readonly failures: Array<string> = [];
  readonly resourceCallsMade: Array<{ readonly run: string; readonly resource: string; readonly function: string }> = [];
  constructor(
    private readonly taken: TakenStep,
    private readonly host: FakeHost,
  ) {}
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
  resourceCalls(): Option.Option<IResourceCalls> {
    const { host, resourceCallsMade } = this;
    const calls: IResourceCalls = {
      *call(input) {
        resourceCallsMade.push({ run: input.run, resource: input.resource, function: input.function });
        return yield* host.call(input);
      },
    };
    return Option.some(calls);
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
const workOn = async ({ fields, host }: { readonly fields: string; readonly host: FakeHost }) => {
  const organization = new Organization(
    {
      run: "run1",
      workflow: commandDocMaintenance.name,
      step: "contents",
      task: { id: "1", fields: storedFields(fields), files: [], notes: [] },
      maybeLastFingerprint: Option.none(),
      maybeModelResource: Option.none(),
      maybeModelChoice: Option.none(),
      maybeAffinityBranch: Option.none(),
      maybeResources: Option.some({ document: { connection: "google:connection", provider: "document", type: "document", instance: "bound-document" } }),
    },
    host,
  );
  await Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [commandDocMaintenance], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, organization),
      Effect.provideService(FileStore.FileStore, new NoFiles()),
    ),
  );
  return organization;
};

describe("a stored task", () => {
  test.each([
    { note: "updated", items: [hostItem("Old", "gone", 0)] },
    { note: "current", items: CURRENT },
  ])("is reported verified with the note $note, every call going to the bound document as its run's", async ({ note, items }) => {
    const host = new FakeHost();
    host.items = items;
    const { completed, failures, resourceCallsMade } = await workOn({ fields: '{"tabId":"project"}', host });
    expect(failures).toEqual([]);
    expect(completed).toMatchObject([{ run: "run1", workflow: "commandDocMaintenance", endState: "verified", note }]);
    expect(resourceCallsMade.length).toBeGreaterThan(0);
    expect(resourceCallsMade.every(({ run, resource }) => run === "run1" && resource === "document")).toBe(true);
  });

  test("a task queued by 0.6, which also names its document, is checked on the bound document", async () => {
    const host = new FakeHost();
    const { completed, resourceCallsMade } = await workOn({ fields: '{"documentId":"1hjTnqlTLdCUDGOZ39RR8h49vixUfOmVLhHpPnJrQk6w","tabId":"project"}', host });
    expect(completed).toMatchObject([{ endState: "verified", note: "updated" }]);
    expect(resourceCallsMade.every(({ resource }) => resource === "document")).toBe(true);
  });

  test("a check that can't be made fails its run, so the task is tried again, and nothing is written", async () => {
    const host = new FakeHost();
    host.tabs = [PROJECT_TAB, { ...TAB_A, title: "" }];
    const { completed, failures } = await workOn({ fields: '{"tabId":"project"}', host });
    expect(completed).toEqual([]);
    expect(failures).toEqual([expect.stringContaining("Unrepresentable child tab")]);
    expect(host.writes()).toEqual([]);
  });

  test.each([
    { fields: '{"tabId":""}', name: "an empty tab" },
    { fields: "{}", name: "no tab" },
  ])("with $name is refused, and reads no document", async ({ fields }) => {
    const host = new FakeHost();
    const { completed, failures } = await workOn({ fields, host });
    expect(completed).toEqual([]);
    expect(failures).toEqual([expect.stringContaining('["tabId"]')]);
    expect(host.calls).toEqual([]);
  });
});
