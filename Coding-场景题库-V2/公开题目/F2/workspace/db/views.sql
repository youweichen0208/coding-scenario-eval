-- Shared persisted view consumed by API exports, daily snapshots, and monthly billing ledgers
CREATE VIEW v_export_records AS
SELECT id, tenant_id, created_at, amount
FROM raw_records
ORDER BY id ASC;
