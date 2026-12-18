# 024 Implementation plan

Introduce a separately enabled financial management permission and a shared
reviewed draft lifecycle for Phases 24–27. Use fixed resource-specific SQL
actions with explicit owner filters, exact PostgreSQL money math and row locks.
Reuse the existing ledger constraints, transaction validation and read tools.
Exercise mixed-currency edits, linked payments, rollback and retries in an
isolated migrated database.
