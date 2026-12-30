export function buildMonthlyLedger(db) {
  return db.query("SELECT * FROM v_export_records");
}
