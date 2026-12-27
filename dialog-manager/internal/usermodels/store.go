package usermodels

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ihub-agents/shared/httpx"
)

var (
	ErrNotFound = errors.New("custom model not found")
	ErrInvalid  = errors.New("invalid custom model")
)

const (
	ProviderOpenAI    = "openai"
	ProviderAnthropic = "anthropic"
	encPrefix         = "v1:"
	opTimeout         = 10 * time.Second
)

// Owner 表示模型归属身份，严格按用户隔离。
type Owner struct {
	UserID string
}

// ThinkingLevelOption 表示模型支持的单个思考等级（key 传给上游，name 为前端展示名）。
type ThinkingLevelOption struct {
	Key  string `json:"key"`
	Name string `json:"name"`
}

// Model 对外返回模型配置（不包含密文与明文密钥）。
type Model struct {
	ID              string                `json:"id"`
	Provider        string                `json:"provider"`
	ModelID         string                `json:"model_id"`
	ModelName       string                `json:"model_name"`
	BaseURL         string                `json:"base_url"`
	APIKeyMask      string                `json:"api_key_mask"`
	MaxInputTokens  *int                  `json:"max_input_tokens"`
	MaxOutputTokens *int                  `json:"max_output_tokens"`
	Thinking        bool                  `json:"thinking"`
	ThinkingLevels  []ThinkingLevelOption `json:"thinking_levels"`
	Temperature     *float64              `json:"temperature"`
	TopP            *float64              `json:"top_p"`
	TopK            *int                  `json:"top_k"`
	CreatedAt       time.Time             `json:"created_at"`
	UpdatedAt       time.Time             `json:"updated_at"`
}

// StoredRow 持久化行（含加密后的 API Key）。
type StoredRow struct {
	Model
	UserID    string
	APIKeyEnc string
}

// SaveInput 创建或更新入参。更新时 APIKey 留空表示保留原密钥。
type SaveInput struct {
	Provider        string                `json:"provider"`
	ModelID         string                `json:"model_id"`
	ModelName       string                `json:"model_name"`
	BaseURL         string                `json:"base_url"`
	APIKey          string                `json:"api_key"`
	MaxInputTokens  *int                  `json:"max_input_tokens"`
	MaxOutputTokens *int                  `json:"max_output_tokens"`
	Thinking        bool                  `json:"thinking"`
	ThinkingLevels  []ThinkingLevelOption `json:"thinking_levels"`
	Temperature     *float64              `json:"temperature"`
	TopP            *float64              `json:"top_p"`
	TopK            *int                  `json:"top_k"`
}

// Repo 抽象持久化后端（PostgreSQL / 内存）。
type Repo interface {
	List(ctx context.Context, owner Owner) ([]StoredRow, error)
	Get(ctx context.Context, owner Owner, id string) (*StoredRow, error)
	Create(ctx context.Context, row StoredRow) (*StoredRow, error)
	Update(ctx context.Context, row StoredRow) (*StoredRow, error)
	Delete(ctx context.Context, owner Owner, id string) error
}

// Cipher 使用 AES-256-GCM 加密/解密用户模型 API 密钥。
type Cipher struct {
	aead cipher.AEAD
}

// NewCipherFromConfig 从配置文件 security.model_key_secret 初始化加解密器（不再读取 MODEL_KEY_SECRET 环境变量）。
// 未配置时：local 环境回退固定开发密钥，非 local 环境暂从内部令牌派生并输出告警以保持过渡期兼容。
func NewCipherFromConfig(secret, env string, log *slog.Logger) (*Cipher, error) {
	secret = strings.TrimSpace(secret)
	if secret == "" {
		secret = httpx.ResolveInternalSecret(env)
		if secret == "" {
			secret = "ihub-local-model-key-dev-only"
		}
		if log != nil && env != "local" {
			log.Warn("security.model_key_secret not set in config, deriving model cipher key from internal secret")
		}
	}
	return NewCipher(secret)
}

func NewCipher(secret string) (*Cipher, error) {
	sum := sha256.Sum256([]byte(secret))
	block, err := aes.NewCipher(sum[:])
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Cipher{aead: aead}, nil
}

func (c *Cipher) Encrypt(plain string) (string, error) {
	nonce := make([]byte, c.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := c.aead.Seal(nonce, nonce, []byte(plain), nil)
	return encPrefix + base64.StdEncoding.EncodeToString(sealed), nil
}

func (c *Cipher) Decrypt(encoded string) (string, error) {
	raw := strings.TrimPrefix(strings.TrimSpace(encoded), encPrefix)
	data, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return "", fmt.Errorf("decode encrypted key: %w", err)
	}
	ns := c.aead.NonceSize()
	if len(data) < ns {
		return "", errors.New("encrypted key too short")
	}
	plain, err := c.aead.Open(nil, data[:ns], data[ns:], nil)
	if err != nil {
		return "", fmt.Errorf("decrypt key: %w", err)
	}
	return string(plain), nil
}

func MaskKey(key string) string {
	s := strings.TrimSpace(key)
	if s == "" {
		return ""
	}
	if len(s) <= 8 {
		return s[:min(2, len(s))] + "••••"
	}
	return s[:4] + "••••" + s[len(s)-4:]
}

func newID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("cm_%d_%x", time.Now().UnixMilli(), b)
}

// Service 封装校验、防 SSRF、密钥加密与归属隔离逻辑。
type Service struct {
	repo        Repo
	cipher      *Cipher
	validateURL func(string) error
}

func NewService(repo Repo, cipher *Cipher) *Service {
	policy := httpx.OutboundPolicy{}
	return &Service{
		repo:        repo,
		cipher:      cipher,
		validateURL: policy.ValidateURL,
	}
}

// SetURLValidator 允许单测注入自定义 URL 校验器以跳过真实 DNS 解析。
func (s *Service) SetURLValidator(fn func(string) error) {
	if fn != nil {
		s.validateURL = fn
	}
}

func (s *Service) validateInput(in *SaveInput, requireKey bool) error {
	in.Provider = strings.ToLower(strings.TrimSpace(in.Provider))
	if in.Provider != ProviderOpenAI && in.Provider != ProviderAnthropic {
		return fmt.Errorf("%w: provider must be openai or anthropic", ErrInvalid)
	}
	in.ModelID = strings.TrimSpace(in.ModelID)
	if in.ModelID == "" || len(in.ModelID) > 128 {
		return fmt.Errorf("%w: model_id required (max 128 chars)", ErrInvalid)
	}
	in.ModelName = strings.TrimSpace(in.ModelName)
	if in.ModelName == "" {
		in.ModelName = in.ModelID
	}
	if len(in.ModelName) > 128 {
		return fmt.Errorf("%w: model_name too long (max 128 chars)", ErrInvalid)
	}
	in.BaseURL = strings.TrimSpace(in.BaseURL)
	if in.BaseURL == "" {
		return fmt.Errorf("%w: base_url required", ErrInvalid)
	}
	if err := s.validateURL(in.BaseURL); err != nil {
		return fmt.Errorf("%w: base_url rejected: %v", ErrInvalid, err)
	}
	in.APIKey = strings.TrimSpace(in.APIKey)
	if requireKey && in.APIKey == "" {
		return fmt.Errorf("%w: api_key required", ErrInvalid)
	}
	if in.MaxInputTokens != nil && *in.MaxInputTokens < 1 {
		return fmt.Errorf("%w: max_input_tokens must be >= 1", ErrInvalid)
	}
	if in.MaxOutputTokens != nil && *in.MaxOutputTokens < 1 {
		return fmt.Errorf("%w: max_output_tokens must be >= 1", ErrInvalid)
	}
	if in.Temperature != nil && (*in.Temperature < 0 || *in.Temperature > 2) {
		return fmt.Errorf("%w: temperature must be in [0, 2]", ErrInvalid)
	}
	if in.TopP != nil && (*in.TopP < 0 || *in.TopP > 1) {
		return fmt.Errorf("%w: top_p must be in [0, 1]", ErrInvalid)
	}
	if in.TopK != nil && *in.TopK < 1 {
		return fmt.Errorf("%w: top_k must be >= 1", ErrInvalid)
	}
	in.ThinkingLevels = normalizeThinkingLevels(in.Thinking, in.ThinkingLevels)
	if len(in.ThinkingLevels) > 16 {
		return fmt.Errorf("%w: thinking_levels max 16 items", ErrInvalid)
	}
	return nil
}

func normalizeThinkingLevels(thinking bool, raw []ThinkingLevelOption) []ThinkingLevelOption {
	if !thinking {
		return []ThinkingLevelOption{}
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]ThinkingLevelOption, 0, len(raw))
	for _, item := range raw {
		key := strings.TrimSpace(item.Key)
		if key == "" {
			continue
		}
		if len(key) > 64 {
			key = key[:64]
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		name := strings.TrimSpace(item.Name)
		if name == "" {
			name = key
		}
		if len(name) > 64 {
			name = name[:64]
		}
		out = append(out, ThinkingLevelOption{Key: key, Name: name})
	}
	return out
}

func (s *Service) List(ctx context.Context, owner Owner) ([]Model, error) {
	rows, err := s.repo.List(ctx, owner)
	if err != nil {
		return nil, err
	}
	out := make([]Model, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.Model)
	}
	return out, nil
}

func (s *Service) Create(ctx context.Context, owner Owner, in SaveInput) (*Model, error) {
	if err := s.validateInput(&in, true); err != nil {
		return nil, err
	}
	enc, err := s.cipher.Encrypt(in.APIKey)
	if err != nil {
		return nil, fmt.Errorf("encrypt api key: %w", err)
	}
	now := time.Now().UTC()
	row := StoredRow{
		Model: Model{
			ID:              newID(),
			Provider:        in.Provider,
			ModelID:         in.ModelID,
			ModelName:       in.ModelName,
			BaseURL:         in.BaseURL,
			APIKeyMask:      MaskKey(in.APIKey),
			MaxInputTokens:  in.MaxInputTokens,
			MaxOutputTokens: in.MaxOutputTokens,
			Thinking:        in.Thinking,
			ThinkingLevels:  in.ThinkingLevels,
			Temperature:     in.Temperature,
			TopP:            in.TopP,
			TopK:            in.TopK,
			CreatedAt:       now,
			UpdatedAt:       now,
		},
		UserID:    owner.UserID,
		APIKeyEnc: enc,
	}
	saved, err := s.repo.Create(ctx, row)
	if err != nil {
		return nil, err
	}
	return &saved.Model, nil
}

func (s *Service) Update(ctx context.Context, owner Owner, id string, in SaveInput) (*Model, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, ErrNotFound
	}
	if err := s.validateInput(&in, false); err != nil {
		return nil, err
	}
	existing, err := s.repo.Get(ctx, owner, id)
	if err != nil {
		return nil, err
	}
	apiKeyEnc := existing.APIKeyEnc
	apiKeyMask := existing.APIKeyMask
	if in.APIKey != "" {
		enc, err := s.cipher.Encrypt(in.APIKey)
		if err != nil {
			return nil, fmt.Errorf("encrypt api key: %w", err)
		}
		apiKeyEnc = enc
		apiKeyMask = MaskKey(in.APIKey)
	}
	row := StoredRow{
		Model: Model{
			ID:              existing.ID,
			Provider:        in.Provider,
			ModelID:         in.ModelID,
			ModelName:       in.ModelName,
			BaseURL:         in.BaseURL,
			APIKeyMask:      apiKeyMask,
			MaxInputTokens:  in.MaxInputTokens,
			MaxOutputTokens: in.MaxOutputTokens,
			Thinking:        in.Thinking,
			ThinkingLevels:  in.ThinkingLevels,
			Temperature:     in.Temperature,
			TopP:            in.TopP,
			TopK:            in.TopK,
			CreatedAt:       existing.CreatedAt,
			UpdatedAt:       time.Now().UTC(),
		},
		UserID:    owner.UserID,
		APIKeyEnc: apiKeyEnc,
	}
	saved, err := s.repo.Update(ctx, row)
	if err != nil {
		return nil, err
	}
	return &saved.Model, nil
}

func (s *Service) Delete(ctx context.Context, owner Owner, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return ErrNotFound
	}
	return s.repo.Delete(ctx, owner, id)
}

// ResolveForUser 仅供后端执行层解密读取完整配置（含明文 API Key）。
// ResolvedEncryptedModel 仅限服务端跨服务透传使用，包含 AES-256-GCM 密文形式的 API Key（避免中间节点接触明文）。
type ResolvedEncryptedModel struct {
	Model
	APIKeyEnc string
}

func (s *Service) ResolveForUserEncrypted(ctx context.Context, owner Owner, id string) (*ResolvedEncryptedModel, error) {
	row, err := s.repo.Get(ctx, owner, strings.TrimSpace(id))
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(row.APIKeyEnc) == "" {
		return nil, ErrInvalid
	}
	return &ResolvedEncryptedModel{Model: row.Model, APIKeyEnc: row.APIKeyEnc}, nil
}

// PGRepo 基于 ihub_dialog 的 user_custom_models 表持久化。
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
create table if not exists user_custom_models (
    id                text primary key,
    user_id           text not null,
    provider          text not null check (provider in ('openai', 'anthropic')),
    model_id          text not null,
    model_name        text not null,
    base_url          text not null,
    api_key_enc       text not null,
    api_key_mask      text not null,
    max_input_tokens  integer,
    max_output_tokens integer,
    thinking          boolean not null default false,
    thinking_levels   jsonb not null default '[]'::jsonb,
    temperature       double precision,
    top_p             double precision,
    top_k             integer,
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now()
);
alter table user_custom_models
    add column if not exists thinking_levels jsonb not null default '[]'::jsonb;
create index if not exists idx_user_custom_models_owner
    on user_custom_models(user_id, created_at desc);`
	if _, err := p.pool.Exec(ctx, ddl); err != nil {
		return err
	}
	p.schemaReady = true
	return nil
}

func scanRow(row pgx.Row) (*StoredRow, error) {
	var r StoredRow
	var levelsRaw []byte
	err := row.Scan(
		&r.ID, &r.UserID,
		&r.Provider, &r.ModelID, &r.ModelName, &r.BaseURL,
		&r.APIKeyEnc, &r.APIKeyMask,
		&r.MaxInputTokens, &r.MaxOutputTokens, &r.Thinking, &levelsRaw,
		&r.Temperature, &r.TopP, &r.TopK,
		&r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	if len(levelsRaw) > 0 {
		_ = json.Unmarshal(levelsRaw, &r.ThinkingLevels)
	}
	if r.ThinkingLevels == nil {
		r.ThinkingLevels = []ThinkingLevelOption{}
	}
	return &r, nil
}

const selectCols = `id, user_id, provider, model_id, model_name, base_url, api_key_enc, api_key_mask, max_input_tokens, max_output_tokens, thinking, thinking_levels, temperature, top_p, top_k, created_at, updated_at`

func (p *PGRepo) List(ctx context.Context, owner Owner) ([]StoredRow, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return nil, err
	}
	rows, err := p.pool.Query(ctx,
		`select `+selectCols+` from user_custom_models where user_id=$1 order by created_at desc`,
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
		`select `+selectCols+` from user_custom_models where id=$1 and user_id=$2`,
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
	levelsJSON, _ := json.Marshal(normalizeThinkingLevels(row.Thinking, row.ThinkingLevels))
	saved, err := scanRow(p.pool.QueryRow(ctx, `
insert into user_custom_models (
    id, user_id, provider, model_id, model_name, base_url,
    api_key_enc, api_key_mask, max_input_tokens, max_output_tokens, thinking, thinking_levels,
    temperature, top_p, top_k, created_at, updated_at
) values (
    $1, $2, $3, $4, $5, $6,
    $7, $8, $9, $10, $11, $12,
    $13, $14, $15, $16, $17
) returning `+selectCols,
		row.ID, row.UserID, row.Provider, row.ModelID, row.ModelName, row.BaseURL,
		row.APIKeyEnc, row.APIKeyMask, row.MaxInputTokens, row.MaxOutputTokens, row.Thinking, levelsJSON,
		row.Temperature, row.TopP, row.TopK, row.CreatedAt, row.UpdatedAt,
	))
	return saved, err
}

func (p *PGRepo) Update(ctx context.Context, row StoredRow) (*StoredRow, error) {
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	if err := p.ensureSchema(ctx); err != nil {
		return nil, err
	}
	levelsJSON, _ := json.Marshal(normalizeThinkingLevels(row.Thinking, row.ThinkingLevels))
	saved, err := scanRow(p.pool.QueryRow(ctx, `
update user_custom_models
set provider=$3, model_id=$4, model_name=$5, base_url=$6,
    api_key_enc=$7, api_key_mask=$8, max_input_tokens=$9, max_output_tokens=$10,
    thinking=$11, thinking_levels=$12, temperature=$13, top_p=$14, top_k=$15, updated_at=$16
where id=$1 and user_id=$2
returning `+selectCols,
		row.ID, row.UserID,
		row.Provider, row.ModelID, row.ModelName, row.BaseURL,
		row.APIKeyEnc, row.APIKeyMask, row.MaxInputTokens, row.MaxOutputTokens,
		row.Thinking, levelsJSON, row.Temperature, row.TopP, row.TopK, row.UpdatedAt,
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
		`delete from user_custom_models where id=$1 and user_id=$2`,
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
