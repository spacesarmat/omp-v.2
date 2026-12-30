// Package migrations holds the versioned PostgreSQL schema files
// (0002_userdata.sql … 0011_watchlist_history_progress_fields.sql) applied at server startup by the
// runner in internal/db. The embed makes them available to the binary
// without runtime filesystem paths; the runner is the only consumer.
package migrations

import "embed"

//go:embed *.sql
var FS embed.FS
