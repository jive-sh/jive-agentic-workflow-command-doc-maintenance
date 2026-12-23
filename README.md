# command-doc-maintenance

The tab workflow takes a documentId and top-level tabId. It reconciles the single native list immediately after the Contents heading against the current child-tab tree in depth-first document order. A revision-locked batch edits the tab, then a new read checks every label, link and bullet level. Worker retries read the document again. Ambiguous headings and replacements that would delete commented text fail for inspection.

The hourly BPMN timer creates one child task per configured project. An organization installs both, child first: their names from the `workflow-names` export, a module that imports nothing, in its installed.ts, which its convex.config.ts installs their components by, and both definitions from the compiled workflows export in its installedWorkflows.ts. The worker step requires ContentsDocs supplied by docsConnector(documentId, api, Schema.Unknown), where api is the existing Google Doc source’s signed googleDocsApi for that document and Schema.Unknown comes from the connector’s Effect installation. This package stores no tokens.

The activity diagram shows the hourly timer and the wait for all project tabs. Each tab check lists the Google Docs
read and batch update operations. A tab that already matches its Contents list needs only the read.

Run `bun install`, `bun run compile`, then `bun run jive:cicd:audit`.
