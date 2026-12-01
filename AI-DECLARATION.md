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

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes and solution plan; the code, tests and documentation are Claude's. A second unattended Claude session then checked it against the approved plan, probed it for ways past the wall against a real Postgres, and closed the gaps it could show (unique indexes with `INCLUDE`, exclusion constraints with `<>`, global inheritance parents, `TRUNCATE`, `pg_execute_server_program`, a shadowed `current_setting`, empty or misspelt schema lists, temporary tables and settings changed inside the work). An independent Claude review then found six more ways past the wall, which a third Claude session reproduced and closed together with the neighbours it could show (foreign tables and user mappings, definer-rights functions and rules, `EXECUTE` on file-reading functions, `WITH HOLD` cursors and `SET ROLE` left on a pooled connection, a wall that prints right with a user-defined operator, partitions and children in unchecked schemas, `TRIGGER`, `REFERENCES`, schema ownership, privileges reached through `SET ROLE`). Nobody has reviewed the code.
- What checks exist: unit tests of the transaction scope with a stand-in for postgres.js, and tests against a real PostgreSQL 18.7 (embedded-postgres) covering tenant isolation for reads, updates, deletes, inserts and moves, read-only transactions, rollback, settings not carrying over on a reused connection, a policy finer than the tenant, concurrent transactions, the startup check against deliberately broken tables, views and logins, transactions whose work leaves a temporary table or held cursor, changes a setting or the database role, or commits early, and prepared statements and a session `search_path` carrying nothing into the next tenant's transaction.
- What doesn't: no human code review, no security audit, no fuzzing, no test against Neon or a connection pooler, and nothing that stops handler SQL from committing early and then writing, or from switching `app.tenant_id` and back within the work (both only partly detected). `pg_read_server_files` and `pg_write_server_files` membership on its own, `lo_export`, and definer-rights code owned by ordinary roles are not checked.
