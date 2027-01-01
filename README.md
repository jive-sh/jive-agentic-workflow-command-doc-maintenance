# jive-agentic-workflow-command-doc-maintenance

This package keeps the Contents list on each configured Google Docs project tab in sync with its child tabs.
It runs every hour and writes only when the list needs to change. Both workflows run without a model.

## How a check runs

1. [Hourly project Contents](workflows/command-doc-maintenance-hourly.bpmn) starts at **Hourly Contents check**.
   It queues one task per entry in `projects` and waits for every task to finish. **All tab checks finished**
   means the parent reached `ended`. Individual checks can still have failed.
2. [Hourly project Contents › Maintain project Contents](workflows/command-doc-maintenance.bpmn) receives a
   `documentId` and a top-level `tabId` at **Project tab queued**. It compares the native list immediately after
   the Contents heading with the child tabs in depth-first document order. If they differ, it submits a
   revision-locked batch and reads the document again to verify every label, link and bullet level.
3. A matching list takes the **Verified** route (`verified`). Each retry starts with a fresh read after at least
   one minute. Three consecutive failed attempts take the **Retries exhausted** route (`failed`). Ambiguous headings and
   edits that would delete commented text require inspection.

## Install in an organization

It runs on `@jive-sh/workflow-platform` 7.3.0 and later, and 8 (`^7.3.0 || ^8.0.0`); CI tests it on 7.3.0 and 8.6.0.

Import `workflowNames` from `jive-agentic-workflow-command-doc-maintenance/workflow-names` in `installed.ts`
so `convex.config.ts` can install the components without loading worker code. In `installedWorkflows.ts`,
import `commandDocMaintenance` and `commandDocMaintenanceHourly` from
`jive-agentic-workflow-command-doc-maintenance/workflows`. Register them in that order, child before parent.

Provide `ContentsDocs` to the worker with `docsConnector(documentId, api, Schema.Unknown)`. Use the Google Doc
source’s signed `googleDocsApi` for that document and `Schema.Unknown` from the connector’s Effect installation.
This package stores no tokens.

## Changing the diagram

Set input titles on BPMN start events. The [code step](src/index.ts) shares the tab workflow’s outcome IDs.
On each gateway branch, `name` selects the outcome and `jive:guard` supplies its queue label. Keep each label
in the diagram only. `bun run compile` generates both workflows and their names. The CI audit
(`bun run jive:cicd:audit`) type-checks those exports, runs the [Contents tests](src/contents.test.ts), lints the code
and checks its format.
