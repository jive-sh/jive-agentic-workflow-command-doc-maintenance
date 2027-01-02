# jive-agentic-workflow-command-doc-maintenance

This package keeps the Contents list on each of an organization's project tabs in sync with the tabs inside it. The
tabs are in a document the organization binds: the package names no document, tab or host, and holds no connector code.
It runs every hour and writes only when the list needs to change. Both workflows run without a model.

## What it depends on

`commandDocMaintenance` declares one resource, `document`, of the
[document provider](https://github.com/jive-sh/jive-resource-provider-document) (`provider: "document"`,
`type: "document"`), with `read` and `write`. The organization binds it to one document on one of its connections, such
as a Google Docs document on a `jive-connector-google` connection. The step reaches it only through the platform's
`Resources`, with the provider's client, so the machine that runs it holds no sign-in to the document's host. The
platform refuses a call to any other resource, or one the declared permissions don't cover, before a connector sees it.

## How a check runs

1. [Hourly project Contents](workflows/command-doc-maintenance-hourly.bpmn) starts at **Hourly Contents check**.
   It queues one task per entry in `projects` and waits for every task to finish. **All tab checks finished**
   means the parent reached `ended`. Individual checks can still have failed. The package names no project tabs: the
   organization names them (below).
2. [Hourly project Contents › Maintain project Contents](workflows/command-doc-maintenance.bpmn) receives a `tabId` at
   **Project tab queued**. It reads the document's tab tree and the list right after the tab's one level-1 heading
   "Contents". The list should name each tab inside the project tab, depth first, with its title linked to the tab, one
   level deeper for each tab it is inside. If the list already says that, nothing is written. Otherwise the step asks
   the document to replace the list, only if the document is still at the revision it read, and then reads the document
   again to check every label, link and level.
3. A write refused because the document changed is read again, up to three times in one run. A matching list takes the
   **Verified** route (`verified`). Each retry starts with a fresh read after at least one minute. Three consecutive
   failed attempts take the **Retries exhausted** route (`failed`), with why in the task's note: among them a tab title
   that can't be one line of a list, and a change that would delete text someone commented on, text with a pending
   suggestion or embedded content, which the document's connector refuses.

What the list should say and the check after a write are in [src/contents.ts](src/contents.ts) and
[src/index.ts](src/index.ts). How a host's indices, revisions, comments and suggestions work is its connector's.

## Install in an organization

It runs on `@jive-sh/workflow-platform` 7.3.0 and later, and 8 (`^7.3.0 || ^8.0.0`); CI tests it on 7.3.0 and 8.6.0.

Import `workflowNames` from `jive-agentic-workflow-command-doc-maintenance/workflow-names` in `installed.ts`
so `convex.config.ts` can install the components without loading worker code. In the organization's list of workflows,
import `commandDocMaintenance` and `commandDocMaintenanceHourly` from
`jive-agentic-workflow-command-doc-maintenance/workflows`, and name the project tabs with `withProjectTabs`. Register them
in that order, child before parent:

```ts
import { withProjectTabs } from "jive-agentic-workflow-command-doc-maintenance";
import { commandDocMaintenance, commandDocMaintenanceHourly } from "jive-agentic-workflow-command-doc-maintenance/workflows";

export const workflows = [commandDocMaintenance, withProjectTabs(commandDocMaintenanceHourly, { tabs: ["t.0", "t.sc2ydnwi1vkm"] })];
```

`withProjectTabs` gives the hourly timer's turn those tabs, checked against the task schema, and refuses an empty tab or
one named twice. Then bind `commandDocMaintenance.document` in the organization's manifest, to a named resource of
provider `document` and type `document` whose id is the document's and whose connector is a connection of a document
connector.

## Changing the diagram

Set input titles on BPMN start events. The [code step](src/index.ts) shares the tab workflow's outcome IDs.
On each gateway branch, `name` selects the outcome and `jive:guard` supplies its queue label. Keep each label
in the diagram only. `bun run compile` generates both workflows and their names. The CI audit
(`bun run jive:cicd:audit`) type-checks those exports, runs the [tests](src/contents.test.ts) against a fake document
behind the platform's `Resources`, lints the code and checks its format.
