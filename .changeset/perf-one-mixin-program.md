---
"@dudousxd/nestjs-codegen": patch
---

A cold generate, and a watch pass after a file is added or removed, builds far fewer TypeScript programs. Controllers built by a factory (`extends createTableController(Entity)`) now share one program instead of rebuilding it for each controller, and a watch pass that changed nothing they read keeps their response types. Enum members that are literals, or that count up from one, are read from the source instead of through a type checker. The generated files are unchanged.
