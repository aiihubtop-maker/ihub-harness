package persist

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// SessionRow 对应 sessions 表一行及关联 messages。
type SessionRow struct {
	ID              string
	UserID          string
	PendingJSON     []byte
	IdempotencyJSON []byte
	UpdatedAt       time.Time
	Messages        []MessageRow
}

// MessageRow 对应 messages 表一行。
type MessageRow struct {
	MessageID         string
	SessionID         string
	Role              string
	Content           string
	RequestID         string
	ParentMessageID   string
	ReplyToMessageID  string
	RunID             string
	ParentRunID       string
	FeedbackJSON      []byte
	ChangeRecordsJSON []byte
	InteractiveJSON   []byte
	ApprovalJSON      []byte
	ApprovalID        string
	ApprovalState     string
	ClarificationJSON []byte
	UsageJSON         []byte
	ToolTraceJSON     []byte
	CreatedAt         time.Time
}

// ApprovalRow 对应 approvals 表一行。
type ApprovalRow struct {
	ID        string
	SessionID string
	RequestID string
	Status    string
	ExpiresAt *time.Time
	Payload   []byte
}

// RunRow 对应 runs 表一行。
type RunRow struct {
	RunID   string
	Payload []byte
}

// EventRow 对应 interactive_events 表一行。
type EventRow struct {
	EventID string
	Payload []byte
}

// RelationalPG 使用正规关系表按主键行级读写，替代 dm_state 整库 JSON 快照。
type RelationalPG struct {
	pool        *pgxpool.Pool
	schemaMu    sync.Mutex
	schemaReady bool
	Reporter    *ErrorReporter
	OnError     func(error)
}

func NewRelationalPG(ctx context.Context, dsn string) (*RelationalPG, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	cfg.MinConns = 0
	if cfg.MaxConns < 2 {
		cfg.MaxConns = 8
	}
	if cfg.ConnConfig.ConnectTimeout <= 0 {
		cfg.ConnConfig.ConnectTimeout = 12 * time.Second
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &RelationalPG{pool: pool}, nil
}

// Pool 暴露底层连接池供集成测试校验。
func (r *RelationalPG) Pool() *pgxpool.Pool { return r.pool }

func (r *RelationalPG) Close() { r.pool.Close() }

func (r *RelationalPG) report(key, op string, err error) error {
	if err == nil {
		return nil
	}
	perr := &Error{Key: key, Op: op, Err: err}
	if r.Reporter != nil {
		r.Reporter.Report(perr)
	}
	if r.OnError != nil {
		r.OnError(perr)
	}
	return perr
}

func nullableJSON(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return string(b)
}

func (r *RelationalPG) ensureSchema(ctx context.Context) error {
	r.schemaMu.Lock()
	defer r.schemaMu.Unlock()
	if r.schemaReady {
		return nil
	}
	const ddl = `
create table if not exists sessions (
    id          text primary key,
    user_id     text not null,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    expires_at  timestamptz
);
alter table sessions add column if not exists pending_json jsonb;
alter table sessions add column if not exists idempotency_json jsonb not null default '{}'::jsonb;
create index if not exists idx_sessions_owner on sessions(user_id, updated_at desc);

create table if not exists messages (
    id          bigserial primary key,
    session_id  text not null references sessions(id) on delete cascade,
    role        text not null,
    content     text not null,
    request_id  text,
    created_at  timestamptz not null default now()
);
create index if not exists idx_messages_session on messages(session_id, id);
alter table messages add column if not exists message_id text;
alter table messages add column if not exists parent_message_id text not null default '';
alter table messages add column if not exists reply_to_message_id text not null default '';
alter table messages add column if not exists run_id text not null default '';
alter table messages add column if not exists parent_run_id text not null default '';
alter table messages add column if not exists feedback_json jsonb;
alter table messages add column if not exists change_records_json jsonb;
alter table messages add column if not exists interactive_json jsonb;
alter table messages add column if not exists approval_json jsonb;
alter table messages add column if not exists approval_id text not null default '';
alter table messages add column if not exists approval_state text not null default '';
alter table messages add column if not exists clarification_json jsonb;
alter table messages add column if not exists usage_json jsonb;
alter table messages add column if not exists tool_trace_json jsonb;
create unique index if not exists idx_messages_message_id on messages(message_id) where message_id is not null and message_id <> '';

create table if not exists approvals (
    id          text primary key,
    session_id  text not null default '',
    request_id  text,
    payload     jsonb not null,
    status      text not null default 'pending',
    created_at  timestamptz not null default now(),
    decided_at  timestamptz
);
alter table approvals add column if not exists expires_at timestamptz;
alter table approvals add column if not exists updated_at timestamptz not null default now();
create index if not exists idx_approvals_session on approvals(session_id);

create table if not exists runs (
    run_id          text primary key,
    session_id      text not null default '',
    message_id      text not null default '',
    user_id         text not null default '',
    status          text not null default '',
    terminal        boolean not null default false,
    canceled        boolean not null default false,
    background      boolean not null default false,
    deadline        timestamptz,
    payload         jsonb not null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);
create index if not exists idx_runs_session_active on runs(session_id) where not terminal;
create index if not exists idx_runs_deadline_active on runs(deadline) where not terminal and not canceled;

create table if not exists interactive_events (
    event_id        text primary key,
    run_id          text not null default '',
    session_id      text not null default '',
    status          text not null default 'pending',
    blocking        boolean not null default false,
    payload         jsonb not null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);
create index if not exists idx_interactive_events_run on interactive_events(run_id);`
	if _, err := r.pool.Exec(ctx, ddl); err != nil {
		return err
	}
	r.schemaReady = true
	return nil
}

// UpsertSession 按 session_id 插入或更新会话元信息、挂起状态与幂等记录。
func (r *RelationalPG) UpsertSession(row SessionRow) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("sessions", "schema", err)
	}
	updatedAt := row.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = time.Now()
	}
	idemp := "{}"
	if len(row.IdempotencyJSON) > 0 {
		idemp = string(row.IdempotencyJSON)
	}
	_, err := r.pool.Exec(ctx, `
insert into sessions (id, user_id, pending_json, idempotency_json, updated_at)
values ($1, $2, $3::jsonb, $4::jsonb, $5)
on conflict (id) do update set
    user_id          = excluded.user_id,
    pending_json     = excluded.pending_json,
    idempotency_json = excluded.idempotency_json,
    updated_at       = excluded.updated_at`,
		row.ID, row.UserID,
		nullableJSON(row.PendingJSON), idemp, updatedAt,
	)
	return r.report("sessions", "upsert", err)
}

// DeleteSession 删除会话及关联消息（兼容未带 ON DELETE CASCADE 的存量表）。
func (r *RelationalPG) DeleteSession(id string) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("sessions", "schema", err)
	}
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return r.report("sessions", "begin", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `delete from messages where session_id=$1`, id); err != nil {
		return r.report("messages", "delete", err)
	}
	if _, err := tx.Exec(ctx, `delete from sessions where id=$1`, id); err != nil {
		return r.report("sessions", "delete", err)
	}
	return r.report("sessions", "commit", tx.Commit(ctx))
}

// UpsertMessage 按 message_id 单行插入或更新消息记录。
func (r *RelationalPG) UpsertMessage(m MessageRow) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("messages", "schema", err)
	}
	createdAt := m.CreatedAt
	if createdAt.IsZero() {
		createdAt = time.Now()
	}
	_, err := r.pool.Exec(ctx, `
insert into messages (
    message_id, session_id, role, content, request_id,
    parent_message_id, reply_to_message_id, run_id, parent_run_id,
    feedback_json, change_records_json, interactive_json, approval_json,
    approval_id, approval_state, clarification_json, usage_json, tool_trace_json, created_at
) values (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9,
    $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb,
    $14, $15, $16::jsonb, $17::jsonb, $18::jsonb, $19
)
on conflict (message_id) where message_id is not null and message_id <> '' do update set
    content             = excluded.content,
    parent_message_id   = excluded.parent_message_id,
    reply_to_message_id = excluded.reply_to_message_id,
    run_id              = excluded.run_id,
    parent_run_id       = excluded.parent_run_id,
    feedback_json       = coalesce(messages.feedback_json, excluded.feedback_json),
    change_records_json = excluded.change_records_json,
    interactive_json    = excluded.interactive_json,
    approval_json       = excluded.approval_json,
    approval_id         = excluded.approval_id,
    approval_state      = excluded.approval_state,
    clarification_json  = excluded.clarification_json,
    usage_json          = excluded.usage_json,
    tool_trace_json = excluded.tool_trace_json`,
		m.MessageID, m.SessionID, m.Role, m.Content, m.RequestID,
		m.ParentMessageID, m.ReplyToMessageID, m.RunID, m.ParentRunID,
		nullableJSON(m.FeedbackJSON), nullableJSON(m.ChangeRecordsJSON),
		nullableJSON(m.InteractiveJSON), nullableJSON(m.ApprovalJSON),
		m.ApprovalID, m.ApprovalState, nullableJSON(m.ClarificationJSON),
		nullableJSON(m.UsageJSON), nullableJSON(m.ToolTraceJSON),
		createdAt,
	)
	return r.report("messages", "upsert", err)
}

// LoadSessions 加载 TTL 内的活跃会话及其消息（供启动时预热本地内存）。
func (r *RelationalPG) LoadSessions(ttl time.Duration) ([]SessionRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return nil, r.report("sessions", "schema", err)
	}
	cutoff := time.Now().Add(-ttl)
	rows, err := r.pool.Query(ctx, `
select id, user_id, pending_json, idempotency_json, updated_at
from sessions
where updated_at >= $1
order by updated_at desc`, cutoff)
	if err != nil {
		return nil, r.report("sessions", "load", err)
	}
	defer rows.Close()

	var out []SessionRow
	byID := map[string]int{}
	for rows.Next() {
		var sr SessionRow
		if err := rows.Scan(&sr.ID, &sr.UserID, &sr.PendingJSON, &sr.IdempotencyJSON, &sr.UpdatedAt); err != nil {
			return nil, r.report("sessions", "scan", err)
		}
		byID[sr.ID] = len(out)
		out = append(out, sr)
	}
	if err := rows.Err(); err != nil {
		return nil, r.report("sessions", "load_err", err)
	}
	if len(out) == 0 {
		return out, nil
	}

	mrows, err := r.pool.Query(ctx, `
select coalesce(message_id, ''), session_id, role, content, coalesce(request_id, ''),
       parent_message_id, reply_to_message_id, run_id, parent_run_id,
       feedback_json, change_records_json, interactive_json, approval_json,
       approval_id, approval_state, clarification_json, usage_json, tool_trace_json, m.created_at
from messages m
join sessions s on s.id = m.session_id
where s.updated_at >= $1
order by m.session_id, m.id asc`, cutoff)
	if err != nil {
		return nil, r.report("messages", "load", err)
	}
	defer mrows.Close()
	for mrows.Next() {
		var mr MessageRow
		if err := mrows.Scan(
			&mr.MessageID, &mr.SessionID, &mr.Role, &mr.Content, &mr.RequestID,
			&mr.ParentMessageID, &mr.ReplyToMessageID, &mr.RunID, &mr.ParentRunID,
			&mr.FeedbackJSON, &mr.ChangeRecordsJSON, &mr.InteractiveJSON, &mr.ApprovalJSON,
			&mr.ApprovalID, &mr.ApprovalState, &mr.ClarificationJSON, &mr.UsageJSON, &mr.ToolTraceJSON, &mr.CreatedAt,
		); err != nil {
			return nil, r.report("messages", "scan", err)
		}
		if idx, ok := byID[mr.SessionID]; ok {
			out[idx].Messages = append(out[idx].Messages, mr)
		}
	}
	if err := mrows.Err(); err != nil {
		return nil, r.report("messages", "load_err", err)
	}
	return out, nil
}

// UpsertApproval 按审批 ID 插入或更新单行审批单。
func (r *RelationalPG) UpsertApproval(row ApprovalRow, decided bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("approvals", "schema", err)
	}
	var decidedAt *time.Time
	if decided {
		now := time.Now()
		decidedAt = &now
	}
	_, err := r.pool.Exec(ctx, `
insert into approvals (id, session_id, request_id, payload, status, expires_at, decided_at, updated_at)
values ($1, $2, $3, $4::jsonb, $5, $6, $7, now())
on conflict (id) do update set
    session_id = excluded.session_id,
    payload    = excluded.payload,
    status     = excluded.status,
    expires_at = excluded.expires_at,
    decided_at = coalesce(excluded.decided_at, approvals.decided_at),
    updated_at = now()`,
		row.ID, row.SessionID, row.RequestID, string(row.Payload), row.Status, row.ExpiresAt, decidedAt,
	)
	return r.report("approvals", "upsert", err)
}

// ClaimApproval 在数据库层通过行锁原子将 pending 审批单转为 processing。
func (r *RelationalPG) ClaimApproval(id string, payload []byte) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return false, r.report("approvals", "schema", err)
	}
	tag, err := r.pool.Exec(ctx, `
update approvals
set status = 'processing', payload = $2::jsonb, updated_at = now()
where id = $1 and status = 'pending' and (expires_at is null or expires_at > now())`,
		id, string(payload),
	)
	if err != nil {
		return false, r.report("approvals", "claim", err)
	}
	return tag.RowsAffected() == 1, nil
}

// DeleteApproval 删除单行过期审批单。
func (r *RelationalPG) DeleteApproval(id string) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("approvals", "schema", err)
	}
	_, err := r.pool.Exec(ctx, `delete from approvals where id=$1`, id)
	return r.report("approvals", "delete", err)
}

// LoadApprovals 加载未过期的审批单。
func (r *RelationalPG) LoadApprovals() ([]ApprovalRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return nil, r.report("approvals", "schema", err)
	}
	rows, err := r.pool.Query(ctx, `
select id, session_id, coalesce(request_id, ''), status, expires_at, payload
from approvals
where expires_at is null or expires_at > now()`)
	if err != nil {
		return nil, r.report("approvals", "load", err)
	}
	defer rows.Close()
	var out []ApprovalRow
	for rows.Next() {
		var ar ApprovalRow
		if err := rows.Scan(&ar.ID, &ar.SessionID, &ar.RequestID, &ar.Status, &ar.ExpiresAt, &ar.Payload); err != nil {
			return nil, r.report("approvals", "scan", err)
		}
		out = append(out, ar)
	}
	if err := rows.Err(); err != nil {
		return nil, r.report("approvals", "load_err", err)
	}
	return out, nil
}

// UpsertRun 按 run_id 单行插入或更新执行记录。
func (r *RelationalPG) UpsertRun(runID, sessionID, messageID, userID, status string, terminal, canceled, background bool, deadline *time.Time, payload []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("runs", "schema", err)
	}
	_, err := r.pool.Exec(ctx, `
insert into runs (run_id, session_id, message_id, user_id, status, terminal, canceled, background, deadline, payload, updated_at)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, now())
on conflict (run_id) do update set
    message_id = excluded.message_id,
    status     = excluded.status,
    terminal   = excluded.terminal,
    canceled   = excluded.canceled,
    background = excluded.background,
    deadline   = excluded.deadline,
    payload    = excluded.payload,
    updated_at = now()`,
		runID, sessionID, messageID, userID, status, terminal, canceled, background, deadline, string(payload),
	)
	return r.report("runs", "upsert", err)
}

// LoadRuns 加载全部执行记录（按创建时间升序）。
func (r *RelationalPG) LoadRuns() ([]RunRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return nil, r.report("runs", "schema", err)
	}
	rows, err := r.pool.Query(ctx, `select run_id, payload from runs order by created_at asc`)
	if err != nil {
		return nil, r.report("runs", "load", err)
	}
	defer rows.Close()
	var out []RunRow
	for rows.Next() {
		var rr RunRow
		if err := rows.Scan(&rr.RunID, &rr.Payload); err != nil {
			return nil, r.report("runs", "scan", err)
		}
		out = append(out, rr)
	}
	if err := rows.Err(); err != nil {
		return nil, r.report("runs", "load_err", err)
	}
	return out, nil
}

// ClaimPendingEvent 仅允许一个副本把待处理事件转为执行中。
func (r *RelationalPG) ClaimPendingEvent(eventID, runID, sessionID string, payload []byte) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	tag, err := r.pool.Exec(ctx, `update interactive_events set status='processing',payload=$4::jsonb,updated_at=now()
 where event_id=$1 and run_id=$2 and session_id=$3 and status='pending'`, eventID, runID, sessionID, string(payload))
	return tag.RowsAffected() == 1, r.report("interactive_events", "claim", err)
}

// UpsertEvent 不能让迟到的注册覆盖已经认领的事件。
func (r *RelationalPG) UpsertEvent(eventID, runID, sessionID, status string, blocking bool, payload []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return r.report("interactive_events", "schema", err)
	}
	_, err := r.pool.Exec(ctx, `
insert into interactive_events (event_id, run_id, session_id, status, blocking, payload, updated_at)
values ($1, $2, $3, $4, $5, $6::jsonb, now())
on conflict (event_id) do update set
    status     = excluded.status,
    blocking   = excluded.blocking,
    payload    = excluded.payload,
    updated_at = now()
where excluded.status <> 'pending' or interactive_events.status = 'pending'`,
		eventID, runID, sessionID, status, blocking, string(payload),
	)
	return r.report("interactive_events", "upsert", err)
}

// LoadEvents 加载全部交互事件（按创建时间升序）。
func (r *RelationalPG) LoadEvents() ([]EventRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.ensureSchema(ctx); err != nil {
		return nil, r.report("interactive_events", "schema", err)
	}
	rows, err := r.pool.Query(ctx, `select event_id, payload from interactive_events order by created_at asc`)
	if err != nil {
		return nil, r.report("interactive_events", "load", err)
	}
	defer rows.Close()
	var out []EventRow
	for rows.Next() {
		var er EventRow
		if err := rows.Scan(&er.EventID, &er.Payload); err != nil {
			return nil, r.report("interactive_events", "scan", err)
		}
		out = append(out, er)
	}
	if err := rows.Err(); err != nil {
		return nil, r.report("interactive_events", "load_err", err)
	}
	return out, nil
}

var _ = errors.Is
var _ = pgx.ErrNoRows

// UpdateFeedback changes only the rating, preserving concurrent edits to the message.
func (r *RelationalPG) UpdateFeedback(sessionID, messageID string, raw []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	tag, err := r.pool.Exec(ctx, `UPDATE messages SET feedback_json=$3::jsonb WHERE session_id=$1 AND message_id=$2 AND role='assistant'`, sessionID, messageID, string(raw))
	if err == nil && tag.RowsAffected() != 1 {
		err = pgx.ErrNoRows
	}
	return r.report("messages", "feedback", err)
}
