---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes and solution plan; the code, tests and documentation are Claude's. A second unattended Claude session then checked it against the approved plan, probed it for ways past the wall against a real Postgres, and closed the gaps it could show (unique indexes with `INCLUDE`, exclusion constraints with `<>`, global inheritance parents, `TRUNCATE`, `pg_execute_server_program`, a shadowed `current_setting`, empty or misspelt schema lists, temporary tables and settings changed inside the work). Nobody has reviewed the code.
- What checks exist: unit tests of the transaction scope with a stand-in for postgres.js, and tests against a real PostgreSQL 18.7 (embedded-postgres) covering tenant isolation for reads, updates, deletes, inserts and moves, read-only transactions, rollback, settings not carrying over on a reused connection, a policy finer than the tenant, concurrent transactions, the startup check against deliberately broken tables, views and logins, and transactions whose work leaves a temporary table, changes a setting or commits early.
- What doesn't: no human code review, no security audit, no fuzzing, no test against Neon or a connection pooler, and nothing that stops handler SQL from committing early and then writing, or from switching `app.tenant_id` and back within the work (both only partly detected). `pg_read_server_files`, `pg_write_server_files` and security-definer functions are not checked.
