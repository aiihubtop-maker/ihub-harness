package store

import (
	"context"

	"ihub-agents/gateway/internal/authsrv/migrations"
)

// initSchema 执行用户级基线 DDL（IF NOT EXISTS，可重复执行）。
func (a *accounts) initSchema(ctx context.Context) error {
	_, err := a.db.ExecContext(ctx, migrations.Init)
	return err
}
