package usermcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ihub-agents/dialog-manager/internal/usermodels"
	"ihub-agents/shared/httpx"
)

var (
	ErrNotFound = errors.New("mcp server not found")
	ErrInvalid  = errors.New("invalid mcp server")
)

const (
	opTimeout          = 10 * time.Second
	defaultTimeoutSecs = 30
	maxTimeoutSecs     = 300
	maxResponseBytes   = 2 << 20 // 2 MiB
	maxToolsPerServer  = 64
)

// Owner 表示用户级远程 MCP 归属身份，严格按用户隔离。
type Owner = usermodels.Owner

// ToolSnapshot 远端 `tools/list` 同步得到的工具快照。
type ToolSnapshot struct {
	Name          string         `json:"name"`
	Description   string         `json:"description"`
	InputSchema   map[string]any `json:"input_schema"`
	NeedsApproval bool           `json:"needs_approval"`
	ReadOnlyHint  bool           `json:"read_only_hint"`
}

// Server 对外返回的脱敏视图（不含 headers_enc 与明文请求头值）。
type Server struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Enabled       bool           `json:"enabled"`
	URL           string         `json:"url"`
	HeaderKeys    []string       `json:"header_keys"`
	DefaultArgs   map[string]any `json:"default_args"`
	TimeoutSecs   int            `json:"timeout_secs"`
	Tools         []ToolSnapshot `json:"tools"`
	LastRefreshAt *int64         `json:"last_refresh_at"`
	LastError     string         `json:"last_error"`
	CreatedAt     time.Time      `json:"created_at"`
	UpdatedAt     time.Time      `json:"updated_at"`
}

// StoredRow 持久化行（含 AES-256-GCM 加密后的请求头 JSON）。
type StoredRow struct {
	Server
	UserID     string
	HeadersEnc string
}

// ResolvedEncryptedServer 仅限服务端内部跨服务透传给 AgentPlatform 使用（携带密文请求头）。
type ResolvedEncryptedServer struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	URL         string         `json:"url"`
	HeadersEnc  string         `json:"headers_enc"`
	DefaultArgs map[string]any `json:"default_args"`
	TimeoutSecs int            `json:"timeout_secs"`
	Tools       []ToolSnapshot `json:"tools"`
}

// SaveInput 创建/更新请求入参。
// 更新时：若 Headers 为 nil 或空 map 且 KeepExistingHeaders 为 true，则保留原有加密请求头。
type SaveInput struct {
	Name                string            `json:"name"`
	Enabled             *bool             `json:"enabled"`
	URL                 string            `json:"url"`
	Headers             map[string]string `json:"headers"`
	KeepExistingHeaders *bool             `json:"keep_existing_headers"`
	DefaultArgs         map[string]any    `json:"default_args"`
	TimeoutSecs         int               `json:"timeout_secs"`
}

// Repo 抽象持久化后端（PostgreSQL / 内存）。
type Repo interface {
	List(ctx context.Context, owner Owner) ([]StoredRow, error)
	Get(ctx context.Context, owner Owner, id string) (*StoredRow, error)
	Create(ctx context.Context, row StoredRow) (*StoredRow, error)
	Update(ctx context.Context, row StoredRow) (*StoredRow, error)
	Delete(ctx context.Context, owner Owner, id string) error
}

// Service 封装校验、防 SSRF、凭据加密与远端 `tools/list` 刷新逻辑。
type Service struct {
	repo        Repo
	cipher      *usermodels.Cipher
	validateURL func(string) error
	httpClient  *http.Client
}

func NewService(repo Repo, cipher *usermodels.Cipher) *Service {
	policy := httpx.OutboundPolicy{}
	return &Service{
		repo:        repo,
		cipher:      cipher,
		validateURL: policy.ValidateURL,
		httpClient:  httpx.NewHTTPClient(0),
	}
}

func (s *Service) SetURLValidator(fn func(string) error) {
	if fn != nil {
		s.validateURL = fn
	}
}

func newID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("mcp_%d_%x", time.Now().UnixMilli(), b)
}

func normalizeHeaders(raw map[string]string) (map[string]string, []string) {
	clean := make(map[string]string, len(raw))
	keys := make([]string, 0, len(raw))
	for k, v := range raw {
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if key == "" || val == "" {
			continue
		}
		clean[key] = val
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return clean, keys
}

func (s *Service) validateInput(in *SaveInput) error {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || len(in.Name) > 64 {
		return fmt.Errorf("%w: name required (max 64 chars)", ErrInvalid)
	}
	in.URL = strings.TrimSpace(in.URL)
	if in.URL == "" {
		return fmt.Errorf("%w: url required", ErrInvalid)
	}
	if !strings.HasPrefix(strings.ToLower(in.URL), "https://") && !strings.HasPrefix(strings.ToLower(in.URL), "http://") {
		return fmt.Errorf("%w: url must start with http:// or https://", ErrInvalid)
	}
	if err := s.validateURL(in.URL); err != nil {
		return fmt.Errorf("%w: url rejected: %v", ErrInvalid, err)
	}
	if in.TimeoutSecs <= 0 {
		in.TimeoutSecs = defaultTimeoutSecs
	}
	if in.TimeoutSecs > maxTimeoutSecs {
		in.TimeoutSecs = maxTimeoutSecs
	}
	if in.DefaultArgs == nil {
		in.DefaultArgs = map[string]any{}
	}
	return nil
}

func (s *Service) encryptHeaders(headers map[string]string) (string, []string, error) {
	clean, keys := normalizeHeaders(headers)
	if len(clean) == 0 {
		return "", []string{}, nil
	}
	if s.cipher == nil {
		return "", nil, errors.New("mcp cipher unavailable")
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		return "", nil, err
	}
	enc, err := s.cipher.Encrypt(string(raw))
	if err != nil {
		return "", nil, err
	}
	return enc, keys, nil
}

func (s *Service) decryptHeaders(headersEnc string) (map[string]string, error) {
	if strings.TrimSpace(headersEnc) == "" {
		return map[string]string{}, nil
	}
	if s.cipher == nil {
		return nil, errors.New("mcp cipher unavailable")
	}
	plain, err := s.cipher.Decrypt(headersEnc)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string)
	if err := json.Unmarshal([]byte(plain), &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Service) List(ctx context.Context, owner Owner) ([]Server, error) {
	rows, err := s.repo.List(ctx, owner)
	if err != nil {
		return nil, err
	}
	out := make([]Server, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.Server)
	}
	return out, nil
}

func (s *Service) Create(ctx context.Context, owner Owner, in SaveInput) (*Server, error) {
	if err := s.validateInput(&in); err != nil {
		return nil, err
	}
	headersEnc, headerKeys, err := s.encryptHeaders(in.Headers)
	if err != nil {
		return nil, fmt.Errorf("encrypt mcp headers: %w", err)
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	now := time.Now().UTC()
	row := StoredRow{
		Server: Server{
			ID:          newID(),
			Name:        in.Name,
			Enabled:     enabled,
			URL:         in.URL,
			HeaderKeys:  headerKeys,
			DefaultArgs: in.DefaultArgs,
			TimeoutSecs: in.TimeoutSecs,
			Tools:       []ToolSnapshot{},
			CreatedAt:   now,
			UpdatedAt:   now,
		},
		UserID:     owner.UserID,
		HeadersEnc: headersEnc,
	}
	saved, err := s.repo.Create(ctx, row)
	if err != nil {
		return nil, err
	}
	return &saved.Server, nil
}

func (s *Service) Update(ctx context.Context, owner Owner, id string, in SaveInput) (*Server, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, ErrNotFound
	}
	if err := s.validateInput(&in); err != nil {
		return nil, err
	}
	existing, err := s.repo.Get(ctx, owner, id)
	if err != nil {
		return nil, err
	}
	headersEnc := existing.HeadersEnc
	headerKeys := existing.HeaderKeys
	keepExisting := in.KeepExistingHeaders != nil && *in.KeepExistingHeaders
	if !keepExisting {
		if in.Headers != nil {
			headersEnc, headerKeys, err = s.encryptHeaders(in.Headers)
			if err != nil {
				return nil, fmt.Errorf("encrypt mcp headers: %w", err)
			}
		}
	} else if len(in.Headers) > 0 {
		// 保留原有未覆盖键，并用新传入的键值合并。
		merged, err := s.decryptHeaders(existing.HeadersEnc)
		if err != nil {
			return nil, fmt.Errorf("decrypt mcp headers: %w", err)
		}
		for k, v := range in.Headers {
			key := strings.TrimSpace(k)
			val := strings.TrimSpace(v)
			if key != "" && val != "" {
				merged[key] = val
			}
		}
		headersEnc, headerKeys, err = s.encryptHeaders(merged)
		if err != nil {
			return nil, fmt.Errorf("encrypt mcp headers: %w", err)
		}
	}
	enabled := existing.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	urlChanged := existing.URL != in.URL
	tools := existing.Tools
	lastRefreshAt := existing.LastRefreshAt
	lastError := existing.LastError
	if urlChanged {
		tools = []ToolSnapshot{}
		lastRefreshAt = nil
		lastError = ""
	}
	row := StoredRow{
		Server: Server{
			ID:            existing.ID,
			Name:          in.Name,
			Enabled:       enabled,
			URL:           in.URL,
			HeaderKeys:    headerKeys,
			DefaultArgs:   in.DefaultArgs,
			TimeoutSecs:   in.TimeoutSecs,
			Tools:         tools,
			LastRefreshAt: lastRefreshAt,
			LastError:     lastError,
			CreatedAt:     existing.CreatedAt,
			UpdatedAt:     time.Now().UTC(),
		},
		UserID:     owner.UserID,
		HeadersEnc: headersEnc,
	}
	saved, err := s.repo.Update(ctx, row)
	if err != nil {
		return nil, err
	}
	return &saved.Server, nil
}

func (s *Service) Delete(ctx context.Context, owner Owner, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return ErrNotFound
	}
	return s.repo.Delete(ctx, owner, id)
}

// Refresh 调用远端 MCP `tools/list` 更新工具快照（走防 SSRF 双次校验）。
func (s *Service) Refresh(ctx context.Context, owner Owner, id string) (*Server, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, ErrNotFound
	}
	existing, err := s.repo.Get(ctx, owner, id)
	if err != nil {
		return nil, err
	}
	if err := s.validateURL(existing.URL); err != nil {
		existing.LastError = fmt.Sprintf("url rejected: %v", err)
		existing.UpdatedAt = time.Now().UTC()
		_, _ = s.repo.Update(ctx, *existing)
		return &existing.Server, fmt.Errorf("%w: %s", ErrInvalid, existing.LastError)
	}
	headers, err := s.decryptHeaders(existing.HeadersEnc)
	if err != nil {
		return nil, fmt.Errorf("decrypt mcp headers: %w", err)
	}
	tools, fetchErr := s.fetchToolsList(ctx, existing.URL, headers, time.Duration(existing.TimeoutSecs)*time.Second)
	now := time.Now().UTC()
	existing.UpdatedAt = now
	if fetchErr != nil {
		existing.LastError = fetchErr.Error()
		_, _ = s.repo.Update(ctx, *existing)
		return &existing.Server, fetchErr
	}
	ms := now.UnixMilli()
	existing.Tools = tools
	existing.LastRefreshAt = &ms
	existing.LastError = ""
	saved, err := s.repo.Update(ctx, *existing)
	if err != nil {
		return nil, err
	}
	return &saved.Server, nil
}

// ResolveSelectedEncrypted 仅按本轮 `@` 选中的 ID 列表读取当前用户已启用的远程 MCP 密文配置。
func (s *Service) ResolveSelectedEncrypted(ctx context.Context, owner Owner, ids []string) ([]ResolvedEncryptedServer, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(ids))
	out := make([]ResolvedEncryptedServer, 0, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		row, err := s.repo.Get(ctx, owner, id)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				continue
			}
			return nil, err
		}
		if !row.Enabled {
			continue
		}
		out = append(out, ResolvedEncryptedServer{
			ID:          row.ID,
			Name:        row.Name,
			URL:         row.URL,
			HeadersEnc:  row.HeadersEnc,
			DefaultArgs: row.DefaultArgs,
			TimeoutSecs: row.TimeoutSecs,
			Tools:       row.Tools,
		})
	}
	return out, nil
}

func (s *Service) fetchToolsList(ctx context.Context, endpoint string, headers map[string]string, timeout time.Duration) ([]ToolSnapshot, error) {
	if timeout <= 0 || timeout > maxTimeoutSecs*time.Second {
		timeout = defaultTimeoutSecs * time.Second
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/list",
		"params":  map[string]any{},
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := s.httpClient
	if client == nil {
		client = httpx.NewHTTPClient(timeout)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request mcp tools/list failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("mcp tools/list returned HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("read mcp response failed: %w", err)
	}
	data, err := decodeMCPRPCPayload(raw, resp.Header.Get("Content-Type"))
	if err != nil {
		return nil, err
	}
	if errVal, ok := data["error"]; ok && errVal != nil {
		return nil, fmt.Errorf("mcp error: %v", errVal)
	}
	result, _ := data["result"].(map[string]any)
	rawTools, _ := result["tools"].([]any)
	tools := make([]ToolSnapshot, 0, len(rawTools))
	for _, item := range rawTools {
		if len(tools) >= maxToolsPerServer {
			break
		}
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := strings.TrimSpace(fmt.Sprint(m["name"]))
		if name == "" || name == "<nil>" {
			continue
		}
		desc := ""
		if d, ok := m["description"].(string); ok {
			desc = d
		}
		schema, _ := m["inputSchema"].(map[string]any)
		if schema == nil {
			schema, _ = m["input_schema"].(map[string]any)
		}
		if schema == nil {
			schema = map[string]any{"type": "object"}
		}
		readOnly := false
		if ann, ok := m["annotations"].(map[string]any); ok {
			if ro, ok := ann["readOnlyHint"].(bool); ok {
				readOnly = ro
			}
		}
		tools = append(tools, ToolSnapshot{
			Name:          name,
			Description:   desc,
			InputSchema:   schema,
			ReadOnlyHint:  readOnly,
			NeedsApproval: !readOnly,
		})
	}
	return tools, nil
}

// decodeMCPRPCPayload 同时兼容 JSON 与 Streamable HTTP SSE (`data: {...}`) 响应。
func decodeMCPRPCPayload(raw []byte, contentType string) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty mcp response")
	}
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		var lastData []byte
		for _, line := range bytes.Split(trimmed, []byte("\n")) {
			line = bytes.TrimSpace(line)
			if bytes.HasPrefix(line, []byte("data:")) {
				chunk := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
				if len(chunk) > 0 && !bytes.Equal(chunk, []byte("[DONE]")) {
					lastData = chunk
				}
			}
		}
		if len(lastData) == 0 {
			return nil, errors.New("empty SSE mcp response")
		}
		trimmed = lastData
	}
	var out map[string]any
	if err := json.Unmarshal(trimmed, &out); err != nil {
		return nil, fmt.Errorf("invalid mcp json response: %w", err)
	}
	return out, nil
}

// PGRepo 基于 ihub_dialog 的 user_mcp_servers 表持久化。
type PGRepo struct {
	pool        *pgxpool.Pool
	schemaMu    sync.Mutex
	schemaReady bool
}

func NewPGRepo(pool *pgxpool.Pool) *PGRepo {
	return &PGRepo{pool: pool}
}

func (p *PGRepo) ensureSchema(ctx context.Context) error {
	p.schemaMu.Lock()
	defer p.schemaMu.Unlock()
	if p.schemaReady {
		return nil
	}
	const ddl = `
create table if not exists user_mcp_servers (
    id              text primary key,
    user_id         text not null,
    name            text not null,
    enabled         boolean not null default true,
    url             text not null,
    headers_enc     text not null default '',
    header_keys     jsonb not null default '[]'::jsonb,
    default_args    jsonb not null default '{}'::jsonb,
    timeout_secs    integer not null default 30,
    tools_json      jsonb not null default '[]'::jsonb,
    last_refresh_at bigint,
    last_error      text not null default '',
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);
create index if not exists idx_user_mcp_servers_owner
    on user_mcp_servers(user_id, created_at desc);`
	if _, err := p.pool.Exec(ctx, ddl); err != nil {
		return err
	}
	p.schemaReady = true
	return nil
}

const selectCols = `id, user_id, name, enabled, url, headers_enc, header_keys, default_args, timeout_secs, tools_json, last_refresh_at, last_error, created_at, updated_at`

func scanRow(row pgx.Row) (*StoredRow, error) {
	var r StoredRow
	var headerKeysRaw, defaultArgsRaw, toolsRaw []byte
	err := row.Scan(
		&r.ID, &r.UserID,
		&r.Name, &r.Enabled, &r.URL, &r.HeadersEnc,
		&headerKeysRaw, &defaultArgsRaw, &r.TimeoutSecs, &toolsRaw,
		&r.LastRefreshAt, &r.LastError, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	if len(headerKeysRaw) > 0 {
		_ = json.Unmarshal(headerKeysRaw, &r.HeaderKeys)
	}
	if r.HeaderKeys == nil {
		r.HeaderKeys = []string{}
	}
	if len(defaultArgsRaw) > 0 {
		_ = json.Unmarshal(defaultArgsRaw, &r.DefaultArgs)
	}
	if r.DefaultArgs == nil {
		r.DefaultArgs = map[string]any{}
	}
	if len(toolsRaw) > 0 {
		_ = json.Unmarshal(toolsRaw, &r.Tools)
	}
	if r.Tools == nil {
		r.Tools = []ToolSnapshot{}
	}
	return &r, nil
}

func (p *PGRepo) List(ctx context.Context, owner Owner) ([]StoredRow, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return nil, err
	}
	rows, err := p.pool.Query(ctx,
		`select `+selectCols+` from user_mcp_servers where user_id=$1 order by created_at desc`,
		owner.UserID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]StoredRow, 0)
	for rows.Next() {
		r, err := scanRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *r)
	}
	return out, rows.Err()
}

func (p *PGRepo) Get(ctx context.Context, owner Owner, id string) (*StoredRow, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return nil, err
	}
	r, err := scanRow(p.pool.QueryRow(ctx,
		`select `+selectCols+` from user_mcp_servers where id=$1 and user_id=$2`,
		id, owner.UserID,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return r, err
}

func (p *PGRepo) Create(ctx context.Context, row StoredRow) (*StoredRow, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return nil, err
	}
	keysJSON, _ := json.Marshal(row.HeaderKeys)
	argsJSON, _ := json.Marshal(row.DefaultArgs)
	toolsJSON, _ := json.Marshal(row.Tools)
	saved, err := scanRow(p.pool.QueryRow(ctx, `
insert into user_mcp_servers (
    id, user_id, name, enabled, url,
    headers_enc, header_keys, default_args, timeout_secs, tools_json,
    last_refresh_at, last_error, created_at, updated_at
) values (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9, $10,
    $11, $12, $13, $14
) returning `+selectCols,
		row.ID, row.UserID, row.Name, row.Enabled, row.URL,
		row.HeadersEnc, keysJSON, argsJSON, row.TimeoutSecs, toolsJSON,
		row.LastRefreshAt, row.LastError, row.CreatedAt, row.UpdatedAt,
	))
	return saved, err
}

func (p *PGRepo) Update(ctx context.Context, row StoredRow) (*StoredRow, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return nil, err
	}
	keysJSON, _ := json.Marshal(row.HeaderKeys)
	argsJSON, _ := json.Marshal(row.DefaultArgs)
	toolsJSON, _ := json.Marshal(row.Tools)
	saved, err := scanRow(p.pool.QueryRow(ctx, `
update user_mcp_servers
set name=$3, enabled=$4, url=$5, headers_enc=$6, header_keys=$7,
    default_args=$8, timeout_secs=$9, tools_json=$10,
    last_refresh_at=$11, last_error=$12, updated_at=$13
where id=$1 and user_id=$2
returning `+selectCols,
		row.ID, row.UserID,
		row.Name, row.Enabled, row.URL, row.HeadersEnc, keysJSON,
		argsJSON, row.TimeoutSecs, toolsJSON,
		row.LastRefreshAt, row.LastError, row.UpdatedAt,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return saved, err
}

func (p *PGRepo) Delete(ctx context.Context, owner Owner, id string) error {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return err
	}
	tag, err := p.pool.Exec(ctx,
		`delete from user_mcp_servers where id=$1 and user_id=$2`,
		id, owner.UserID,
	)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}
