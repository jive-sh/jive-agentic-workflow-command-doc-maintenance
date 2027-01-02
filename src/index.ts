import { Array as Arr, Data, Effect, Option, pipe, Schema } from "effect";
import { type ResourceDeclaration, Resources, TaskSchema, Workflow } from "@jive-sh/workflow-platform";
import { documentClient } from "jive-resource-provider-document/client/index.ts";
import { CONTENTS_HEADING, expectedItems, listMatches } from "./contents";

/**
 * The document whose project tabs the workflow keeps a Contents list on. The organization binds it to one document on one
 * of its connections; the workflow never names a document, a host or a credential. It reads the tab tree and a section, and
 * replaces the section's list.
 */
const document = { provider: "document", type: "document", permissions: ["read", "write"] } satisfies ResourceDeclaration;

/** A write refused because the document changed since it was read is read again this many times in one run. */
export const WRITE_ATTEMPTS = 3;

/** The document kept changing between each read and the write that followed it. */
export class DocumentKeptChanging extends Data.TaggedError("DocumentKeptChanging")<{ readonly attempts: number }> {
  override get message() {
    return `The document changed before each of ${this.attempts} writes, so nothing was written`;
  }
}
/** What was saved doesn't say what the tab tree calls for. */
export class SavedContentsDiffer extends Data.TaggedError("SavedContentsDiffer")<{ readonly tabId: string }> {
  override get message() {
    return `Saved Contents differ from the live tab tree of ${this.tabId}`;
  }
}
/** The document gives the connected account no revision, so nothing it read can be written back safely. */
export class NoRevision extends Data.TaggedError("NoRevision")<{ readonly tabId: string }> {
  override get message() {
    return "The document gives the connected account no revision, so the list can't be written";
  }
}

/** Makes the project tab's Contents list match the tabs inside it. "current" when it already did, "updated" once it does. */
export const reconcile = Effect.fn(function* ({ tabId }: { readonly tabId: string }) {
  const bound = documentClient({ resource: "document" });
  /** The tree and the list as they are, and what the list should say. */
  const inspect = Effect.fn(function* () {
    const outline = yield* bound.readOutline();
    const expected = yield* expectedItems({ tabs: outline.tabs, projectTab: tabId });
    const section = yield* bound.readSectionList({ tab: tabId, heading: CONTENTS_HEADING });
    return { outline, expected, section, matches: listMatches({ read: section.items, expected }) };
  });
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    const { outline, expected, section, matches } = yield* inspect();
    if (matches) return "current";
    if (Option.isNone(outline.maybeRevision)) return yield* new NoRevision({ tabId });
    const revision = outline.maybeRevision.value;
    // The tree and the list were read at different revisions: what the list should say may already be out of date.
    if (!Option.contains(section.maybeRevision, revision)) continue;
    const replacement = yield* bound.replaceSectionList({ tab: tabId, heading: CONTENTS_HEADING, ifRevision: revision, items: expected });
    if (replacement._tag === "Conflict") continue;
    if (!(yield* inspect()).matches) return yield* new SavedContentsDiffer({ tabId });
    return "updated";
  }
  return yield* new DocumentKeptChanging({ attempts: WRITE_ATTEMPTS });
});

const fields = Schema.Struct({ tabId: Schema.NonEmptyString });
export const tabTask = TaskSchema.make({ fields });
export const commandDocMaintenance = {
  task: tabTask,
  budgets: { agents: 0, cpu: 1 },
  endStates: ["verified", "failed"],
  resources: { document },
} as const;
export const contents = Workflow.stepsOf(tabTask).code({
  ...Workflow.STEP_DEFAULTS,
  maybeActivity: Option.some({
    ...Workflow.ACTIVITY_DEFAULTS,
    title: "Update the Contents list",
    description: "Compare the list with the live tab tree, save any changes and verify the result.",
    maybeQuestion: Option.some("Does the list match the tab tree?"),
    effects: [
      { op: "action", resource: "document", name: "documents.readOutline" },
      { op: "action", resource: "document", name: "documents.readSectionList" },
      { op: "action", resource: "document", name: "documents.replaceSectionList" },
    ],
  }),
  access: { ...Workflow.NO_ACCESS, services: [Resources.Resources], resources: ["document"] },
  endStates: commandDocMaintenance.endStates,
  maybeRetries: Option.some({ limit: 3, delayMs: 60000, giveUp: "failed" } as const),
  run: function* (task) {
    return pipe(Workflow.outcome("verified"), Workflow.withNote(yield* reconcile(task.fields)));
  },
});

/** The project tabs an hourly turn checks. An organization names them with `withProjectTabs`; the package names none. */
const hourlyFields = Schema.Struct({
  projects: Schema.Array(fields).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export const commandDocMaintenanceHourly = {
  task: TaskSchema.make({ fields: hourlyFields }),
  budgets: { agents: 0, cpu: 1 },
  endStates: ["ended"],
} as const;

/**
 * The hourly workflow with its timer's turn checking `tabs`, the organization's project tabs of the document it bound to
 * `commandDocMaintenance.document`. The platform checks the tabs against the task schema where the organization declares
 * them, and refuses an empty tab; this refuses a tab named twice. The timer is the hourly workflow's one timer, whatever id its
 * diagram's compiler gave it.
 */
type HourlyWorkflow = Pick<Workflow.WorkflowDefinition, "name" | "graph" | "task">;
export const withProjectTabs = <W extends HourlyWorkflow>(workflow: W, { tabs }: { readonly tabs: ReadonlyArray<string> }): W => {
  if (new Set(tabs).size !== tabs.length) throw new TypeError(`withProjectTabs: a tab is named more than once in ${tabs.join(", ")}`);
  const timers = workflow.graph.events.filter((event) => event.kind === "timer");
  const maybeTimer = Option.filter(Arr.head(timers), () => timers.length === 1);
  if (Option.isNone(maybeTimer)) throw new TypeError(`withProjectTabs: ${workflow.name} has ${timers.length} timers, not one`);
  return Workflow.withTurnFields(workflow, maybeTimer.value.id, { projects: tabs.map((tabId) => ({ tabId })) });
};
