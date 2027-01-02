// Runs SQL written for either database: a query's `$1` is SQLite's `?1`, which binds by position too. Returns the rows.
export const sqliteQuery = db => (sql, params = []) => db.prepare(sql.replaceAll('$', '?')).all(...params)
