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

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes and solution plan; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests of the transaction scope with a stand-in for postgres.js, and tests against a real PostgreSQL 18.7 (embedded-postgres) covering tenant isolation for reads, updates, deletes, inserts and moves, read-only transactions, rollback, settings not carrying over on a reused connection, a policy finer than the tenant, concurrent transactions, and the startup check against deliberately broken tables, views and logins.
- What doesn't: no human code review, no security audit, no fuzzing, no test against Neon or a connection pooler, and nothing that stops handler SQL from changing `app.tenant_id` itself.
