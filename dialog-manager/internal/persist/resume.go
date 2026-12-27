package persist

import (
	"context"
	"time"
)

// QueueResume atomically consumes a parent and persists the dispatchable child.
// Only patch the owned fields so concurrent notification metadata is preserved.
func (r *RelationalPG) QueueResume(parent, child, message string, deadline time.Time, payload []byte) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return false, r.report("runs", "resume_begin", err)
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE runs SET payload=jsonb_set(payload,'{ResumedOnce}','true'),updated_at=now()
 WHERE run_id=$1 AND NOT canceled AND NOT coalesce((payload->>'ResumedOnce')::boolean,false)`, parent)
	if err != nil || tag.RowsAffected() != 1 {
		return false, r.report("runs", "resume_parent", err)
	}
	_, err = tx.Exec(ctx, `INSERT INTO runs(run_id,session_id,message_id,user_id,status,terminal,canceled,background,deadline,payload,updated_at)
 SELECT $2,session_id,$3,user_id,'resume_queued',false,false,true,$4,$5::jsonb,now() FROM runs WHERE run_id=$1`,
		parent, child, message, deadline, string(payload))
	if err != nil {
		return false, r.report("runs", "resume_child", err)
	}
	_, err = tx.Exec(ctx, `UPDATE interactive_events SET payload=jsonb_set(payload,'{ResumePending}','false'),updated_at=now()
 WHERE run_id=$1 AND payload->>'ResumePending'='true'`, parent)
	if err != nil {
		return false, r.report("interactive_events", "resume_clear", err)
	}
	if err = tx.Commit(ctx); err != nil {
		return false, r.report("runs", "resume_commit", err)
	}
	return true, nil
}

func (r *RelationalPG) StartQueuedResume(runID string) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	tag, err := r.pool.Exec(ctx, `UPDATE runs SET status='running',payload=jsonb_set(payload,'{Status}','"running"'),updated_at=now()
 WHERE run_id=$1 AND status='resume_queued' AND NOT terminal AND NOT canceled`, runID)
	return tag.RowsAffected() == 1, r.report("runs", "resume_dispatch", err)
}
