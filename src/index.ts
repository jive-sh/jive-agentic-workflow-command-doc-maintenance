import { Context, Effect, Option, pipe, Schema } from "effect";
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform";
import { type Batch, Document, plan, type Target } from "./contents";

export const projectDocument = "1hjTnqlTLdCUDGOZ39RR8h49vixUfOmVLhHpPnJrQk6w";
export const projects = ["t.0", "t.sc2ydnwi1vkm", "t.j9y3q3359c2i", "t.lm3taahtp69z"].map((tabId) => ({ documentId: projectDocument, tabId }));

interface Docs {
  read(documentId: string): Effect.Effect<Document, unknown>;
  write(documentId: string, batch: Batch): Effect.Effect<void, unknown>;
}
export class ContentsDocs extends Context.Service<ContentsDocs, Docs>()("command-doc-maintenance/Docs") {}

// Bind to the Google Doc source's signed googleDocsApi instance for this document.
interface SignedDocsApi<ResponseSchema> {
  get(url: string, schema: ResponseSchema): Effect.fn.Return<{ body: unknown }, unknown>;
  send(call: { method: "POST"; url: string; body: unknown }, schema: ResponseSchema): Effect.fn.Return<{ body: unknown }, unknown>;
}
export function docsConnector<ResponseSchema>(documentId: string, api: SignedDocsApi<ResponseSchema>, responseSchema: ResponseSchema): Docs {
  const url = "https://docs.googleapis.com/v1/documents/" + encodeURIComponent(documentId);
  return {
    read: Effect.fn(function* (id) {
      if (id !== documentId) return yield* Effect.fail("Doc outside this connection");
      const result = yield* api.get(
        url + "?includeTabsContent=true&commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED&suggestionsViewMode=SUGGESTIONS_INLINE",
        responseSchema,
      );
      return yield* Schema.decodeUnknownEffect(Document)(result.body);
    }),
    write: Effect.fn(function* (id, batch) {
      if (id !== documentId) return yield* Effect.fail("Doc outside this connection");
      yield* api.send({ method: "POST", url: url + ":batchUpdate", body: batch }, responseSchema);
    }),
  };
}
export const reconcile = Effect.fn(function* (target: Target) {
  const docs = yield* ContentsDocs;
  const inspect = Effect.fn(function* () {
    const doc = yield* docs.read(target.documentId);
    return yield* plan(doc, target);
  });
  const batch = yield* inspect();
  if (batch.requests.length === 0) return "current";
  yield* docs.write(target.documentId, batch);
  if ((yield* inspect()).requests.length > 0) return yield* Effect.fail("Saved Contents differ from the live tab tree");
  return "updated";
});

const fields = Schema.Struct({ documentId: Schema.NonEmptyString, tabId: Schema.NonEmptyString });
export const tabTask = TaskSchema.make({ fields });
export const commandDocMaintenance = {
  task: tabTask,
  budgets: { agents: 0, cpu: 1 },
  endStates: ["verified", "failed"],
} as const;
export const contents = Workflow.stepsOf(tabTask).code({
  ...Workflow.STEP_DEFAULTS,
  maybeActivity: Option.some({
    ...Workflow.ACTIVITY_DEFAULTS,
    title: "Update the Contents list",
    description: "Compare the list with the live tab tree, save any changes and verify the result.",
    maybeQuestion: Option.some("Does the list match the tab tree?"),
    effects: [
      { op: "action", resource: "Google Docs", name: "documents.get" },
      { op: "action", resource: "Google Docs", name: "documents.batchUpdate" },
    ],
  }),
  access: { ...Workflow.NO_ACCESS, services: [ContentsDocs] },
  endStates: commandDocMaintenance.endStates,
  maybeRetries: Option.some({ limit: 3, delayMs: 60000, giveUp: "failed" } as const),
  run: function* (task) {
    return pipe(Workflow.outcome("verified"), Workflow.withNote(yield* reconcile(task.fields)));
  },
});
export const commandDocMaintenanceHourly = {
  task: TaskSchema.make({
    fields: Schema.Struct({
      projects: Schema.Array(fields).pipe(Schema.withDecodingDefaultKey(Effect.succeed(projects))),
    }),
  }),
  budgets: { agents: 0, cpu: 1 },
  endStates: ["ended"],
} as const;
