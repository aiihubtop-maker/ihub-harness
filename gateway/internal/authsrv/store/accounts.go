package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

const sessionTTL = 7 * 24 * time.Hour

// dummyPasswordHash 仅用于用户不存在时补做一次 bcrypt，拉平响应耗时防用户名枚举。
var dummyPasswordHash = func() []byte {
	h, err := bcrypt.GenerateFromPassword([]byte("dummy-password-timing"), bcrypt.DefaultCost)
	if err != nil {
		panic(err)
	}
	return h
}()

// verifyPassword 校验密码；用户不存在/已禁用（userErr 非空）时仍对固定 dummy hash
// 执行一次 bcrypt，使“用户不存在”与“密码错误”的耗时不可区分。
func verifyPassword(u *User, password string, userErr error) bool {
	if userErr != nil || u == nil {
		_ = bcrypt.CompareHashAndPassword(dummyPasswordHash, []byte(password))
		return false
	}
	if len(password) > 72 {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(u.PasswordHash), []byte(password)) == nil
}

// ---------- 用户读取 ----------

const userColumns = "id,username,email,password_hash,roles,features,disabled,created_at"

func (a *accounts) scanUser(row interface{ Scan(...any) error }) (*User, error) {
	var (
		u         User
		rolesJSON string
		featJSON  string
		disabled  int
		created   string
	)
	err := row.Scan(&u.ID, &u.Username, &u.Email, &u.PasswordHash, &rolesJSON, &featJSON, &disabled, &created)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal([]byte(rolesJSON), &u.Roles); err != nil {
		u.Roles = []string{"user"}
	}
	if err = json.Unmarshal([]byte(featJSON), &u.Features); err != nil {
		u.Features = []string{}
	}
	if u.Roles == nil {
		u.Roles = []string{"user"}
	}
	if u.Features == nil {
		u.Features = []string{}
	}
	u.Disabled = disabled != 0
	createdAt, err := a.parseTS(created)
	if err != nil {
		return nil, err
	}
	u.CreatedAt = createdAt
	return &u, nil
}

func (a *accounts) GetUser(ctx context.Context, userID string) (*User, error) {
	return a.scanUser(a.db.QueryRowContext(ctx, "SELECT "+userColumns+" FROM users WHERE id=$1", userID))
}

func (a *accounts) ListUsers(ctx context.Context) ([]*User, error) {
	rows, err := a.db.QueryContext(ctx, "SELECT "+userColumns+" FROM users ORDER BY created_at DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []*User{}
	for rows.Next() {
		u, err := a.scanUser(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, u)
	}
	return list, rows.Err()
}

func isUniqueErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "23505") || strings.Contains(msg, "UNIQUE constraint failed")
}

func marshalList(items []string) string {
	if items == nil {
		items = []string{}
	}
	raw, _ := json.Marshal(items)
	return string(raw)
}

func (a *accounts) insertUser(ctx context.Context, tx *sql.Tx, in Input, passwordHash string) (*User, error) {
	roles := in.Roles
	if len(roles) == 0 {
		roles = []string{"user"}
	}
	u := &User{
		ID:           newID("usr_"),
		Username:     strings.TrimSpace(in.Username),
		Email:        strings.ToLower(strings.TrimSpace(in.Email)),
		PasswordHash: passwordHash,
		Roles:        roles,
		CreatedAt:    time.Now().UTC(),
	}
	_, err := tx.ExecContext(ctx,
		`INSERT INTO users(id,username,email,password_hash,roles,features,disabled,created_at)
		 VALUES($1,$2,$3,$4,$5,$6,0,$7)`,
		u.ID, u.Username, u.Email, u.PasswordHash, marshalList(u.Roles), marshalList(nil), a.ts(u.CreatedAt))
	if err != nil {
		if isUniqueErr(err) {
			return nil, ErrExists
		}
		return nil, err
	}
	return u, nil
}

// available 校验用户名 / 邮箱全局唯一。
func (a *accounts) available(ctx context.Context, tx *sql.Tx, username, email string) error {
	var exists bool
	err := tx.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM users WHERE lower(username)=$1 OR lower(trim(email))=$2)`,
		strings.ToLower(strings.TrimSpace(username)), strings.ToLower(strings.TrimSpace(email))).Scan(&exists)
	if err != nil {
		return err
	}
	if exists {
		return ErrExists
	}
	return nil
}

// ---------- 登录 ----------

// CreateUser 供管理端直接建用户。
func (a *accounts) CreateUser(ctx context.Context, in Input) (*User, error) {
	in.Username = strings.TrimSpace(in.Username)
	in.Email = strings.ToLower(strings.TrimSpace(in.Email))
	if in.Username == "" || in.Email == "" || len(in.Password) < 8 || len(in.Password) > 72 {
		return nil, ErrInvalid
	}
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err = a.available(ctx, tx, in.Username, in.Email); err != nil {
		return nil, err
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(in.Password), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}
	u, err := a.insertUser(ctx, tx, in, string(hash))
	if err != nil {
		return nil, err
	}
	if _, err = a.ensureProfile(ctx, tx, u); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	a.maybeCleanupExpired(ctx)
	return u, nil
}

func (a *accounts) queryRow(ctx context.Context, tx *sql.Tx, query string, args ...any) *sql.Row {
	if tx != nil {
		return tx.QueryRowContext(ctx, query, args...)
	}
	return a.db.QueryRowContext(ctx, query, args...)
}

func (a *accounts) findByUsername(ctx context.Context, tx *sql.Tx, username string) (*User, error) {
	u, err := a.scanUser(a.queryRow(ctx, tx,
		"SELECT "+userColumns+" FROM users WHERE lower(username)=$1 AND disabled=0", strings.ToLower(strings.TrimSpace(username))))
	return u, err
}

func (a *accounts) Login(ctx context.Context, in Input) (*Result, error) {
	if strings.TrimSpace(in.Username) == "" || in.Password == "" {
		return nil, ErrInvalid
	}
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	u, err := a.findByUsername(ctx, tx, in.Username)
	if !verifyPassword(u, in.Password, err) {
		return nil, ErrInvalid
	}
	profile, err := a.ensureProfile(ctx, tx, u)
	if err != nil {
		return nil, err
	}
	session, err := a.createSession(ctx, tx, u.ID)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	a.maybeCleanupExpired(ctx)
	return &Result{User: u, Session: session, Profile: profile}, nil
}

func (a *accounts) createSession(ctx context.Context, tx *sql.Tx, userID string) (*Session, error) {
	token, err := randomHex(32)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	s := &Session{Token: token, TokenHash: HashToken(token), UserID: userID, ExpiresAt: now.Add(sessionTTL)}
	_, err = tx.ExecContext(ctx,
		"INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES($1,$2,$3,$4)",
		s.TokenHash, s.UserID, a.ts(s.ExpiresAt), a.ts(now))
	if err != nil {
		return nil, err
	}
	return s, nil
}

// ---------- 会话 ----------

func (a *accounts) ValidateSession(ctx context.Context, token string) (*User, error) {
	if token == "" {
		return nil, ErrInvalid
	}
	var userID, expires string
	err := a.db.QueryRowContext(ctx,
		"SELECT user_id,expires_at FROM sessions WHERE token_hash=$1", HashToken(token)).Scan(&userID, &expires)
	if err != nil {
		return nil, ErrInvalid
	}
	expiresAt, err := a.parseTS(expires)
	if err != nil {
		return nil, ErrInvalid
	}
	if time.Now().UTC().After(expiresAt) {
		_, _ = a.db.ExecContext(ctx, "DELETE FROM sessions WHERE token_hash=$1", HashToken(token))
		return nil, ErrInvalid
	}
	u, err := a.GetUser(ctx, userID)
	if err != nil || u.Disabled {
		return nil, ErrInvalid
	}
	return u, nil
}

func (a *accounts) DeleteSession(ctx context.Context, token string) error {
	if token == "" {
		return nil
	}
	_, err := a.db.ExecContext(ctx, "DELETE FROM sessions WHERE token_hash=$1", HashToken(token))
	return err
}

// ---------- 管理端用户更新 ----------

func (a *accounts) UpdateUser(ctx context.Context, userID string, roles, features *[]string, disabled *bool) (*User, error) {
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	exists := false
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)", userID).Scan(&exists); err != nil {
		return nil, err
	}
	if !exists {
		return nil, ErrNotFound
	}
	if roles != nil {
		_, err = tx.ExecContext(ctx, "UPDATE users SET roles=$1 WHERE id=$2", marshalList(*roles), userID)
		if err != nil {
			return nil, err
		}
	}
	if features != nil {
		_, err = tx.ExecContext(ctx, "UPDATE users SET features=$1 WHERE id=$2", marshalList(*features), userID)
		if err != nil {
			return nil, err
		}
	}
	if disabled != nil {
		dis := 0
		if *disabled {
			dis = 1
		}
		if _, err = tx.ExecContext(ctx, "UPDATE users SET disabled=$1 WHERE id=$2", dis, userID); err != nil {
			return nil, err
		}
		if *disabled {
			if _, err = tx.ExecContext(ctx, "DELETE FROM sessions WHERE user_id=$1", userID); err != nil {
				return nil, err
			}
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return a.GetUser(ctx, userID)
}

// ---------- 个人资料 ----------

func (a *accounts) claim(ctx context.Context, tx *sql.Tx, u *User, name string) error {
	var owner string
	err := tx.QueryRowContext(ctx,
		`INSERT INTO nickname_owners(nickname,user_id) VALUES($1,$2)
		 ON CONFLICT(nickname) DO UPDATE SET user_id=excluded.user_id
		 WHERE nickname_owners.user_id=excluded.user_id RETURNING user_id`,
		name, u.ID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrExists
	}
	return err
}

var nicknamePrefixes = []string{"晴空小鹿", "星河海豚", "晨曦白鹭", "山间松鼠", "云端飞鸟", "月光小熊"}

// randomName 生成一个带 8 位编号的随机昵称（编号空间 10^8）。
func randomName() (string, error) {
	const numbers = 100000000
	n, err := rand.Int(rand.Reader, big.NewInt(int64(len(nicknamePrefixes)*numbers)))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s#%08d", nicknamePrefixes[n.Int64()/numbers], n.Int64()%numbers), nil
}

func (a *accounts) ensureProfile(ctx context.Context, tx *sql.Tx, u *User) (*Profile, error) {
	var p Profile
	err := tx.QueryRowContext(ctx,
		"SELECT nickname,avatar_url FROM profiles WHERE user_id=$1", u.ID).Scan(&p.Nickname, &p.Avatar)
	if !errors.Is(err, sql.ErrNoRows) {
		return &p, err
	}
	// 昵称唯一键冲突时换一个随机名重试（claim 冲突不会使事务失效），避免建号直接失败。
	name := ""
	for attempt := 0; attempt < 8; attempt++ {
		name, err = randomName()
		if err != nil {
			return nil, err
		}
		if err = a.claim(ctx, tx, u, name); err == nil {
			break
		}
		if !errors.Is(err, ErrExists) {
			return nil, err
		}
		if attempt == 7 {
			return nil, ErrNicknameExhausted
		}
	}
	_, err = tx.ExecContext(ctx,
		"INSERT INTO profiles(user_id,nickname,avatar_url) VALUES($1,$2,$3)", u.ID, name, "")
	if err != nil {
		return nil, err
	}
	return &Profile{Nickname: name}, nil
}

func (a *accounts) Profile(ctx context.Context, u *User, patch *ProfilePatch) (*Profile, error) {
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	profile, err := a.ensureProfile(ctx, tx, u)
	if err != nil {
		return nil, err
	}
	if patch == nil {
		return profile, tx.Commit()
	}
	old := profile.Nickname
	if patch.Nickname != nil {
		profile.Nickname = strings.TrimSpace(*patch.Nickname)
		if profile.Nickname == "" {
			return nil, ErrInvalid
		}
		if err = a.claim(ctx, tx, u, profile.Nickname); err != nil {
			return nil, err
		}
	}
	if patch.Avatar != nil {
		profile.Avatar = *patch.Avatar
	}
	if _, err = tx.ExecContext(ctx,
		"UPDATE profiles SET nickname=$1,avatar_url=$2 WHERE user_id=$3",
		profile.Nickname, profile.Avatar, u.ID); err != nil {
		return nil, err
	}
	if old != profile.Nickname {
		if _, err = tx.ExecContext(ctx,
			`DELETE FROM nickname_owners WHERE nickname=$1 AND user_id=$2
			 AND NOT EXISTS(SELECT 1 FROM profiles WHERE user_id=$2 AND nickname=$1)`,
			old, u.ID); err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return profile, nil
}

// ---------- API Key ----------

func (a *accounts) scanAPIKey(row interface{ Scan(...any) error }) (*APIKey, error) {
	var (
		k       APIKey
		expires sql.NullString
		revoked int
		created string
	)
	if err := row.Scan(&k.ID, &k.Hash, &k.UserID, &expires, &revoked, &created); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	k.Revoked = revoked != 0
	if expires.Valid && expires.String != "" {
		expiresAt, err := a.parseTS(expires.String)
		if err != nil {
			return nil, err
		}
		k.ExpiresAt = expiresAt
	}
	createdAt, err := a.parseTS(created)
	if err != nil {
		return nil, err
	}
	k.CreatedAt = createdAt
	return &k, nil
}

const apiKeyColumns = "id,key_hash,user_id,expires_at,revoked,created_at"

func (a *accounts) CreateAPIKey(ctx context.Context, userID string, ttl time.Duration) (string, *APIKey, error) {
	if _, err := a.GetUser(ctx, userID); err != nil {
		return "", nil, ErrNotFound
	}
	randPart, err := randomHex(24)
	if err != nil {
		return "", nil, err
	}
	plain := "ihub_" + randPart
	now := time.Now().UTC()
	k := &APIKey{ID: newID("key_"), Hash: HashToken(plain), UserID: userID, CreatedAt: now}
	var expVal any
	if ttl > 0 {
		k.ExpiresAt = now.Add(ttl)
		expVal = a.ts(k.ExpiresAt)
	}
	_, err = a.db.ExecContext(ctx,
		`INSERT INTO api_keys(id,key_hash,user_id,expires_at,revoked,created_at)
		 VALUES($1,$2,$3,$4,0,$5)`,
		k.ID, k.Hash, k.UserID, expVal, a.ts(now))
	if err != nil {
		return "", nil, err
	}
	return plain, k, nil
}

func (a *accounts) SeedKey(ctx context.Context, plain string, u *User) error {
	_, err := a.db.ExecContext(ctx,
		`INSERT INTO api_keys(id,key_hash,user_id,expires_at,revoked,created_at)
		 VALUES($1,$2,$3,NULL,0,$4) ON CONFLICT(key_hash) DO NOTHING`,
		newID("key_"), HashToken(plain), u.ID, a.ts(time.Now().UTC()))
	return err
}

func (a *accounts) RevokeAPIKey(ctx context.Context, keyID string) (string, error) {
	var keyHash string
	err := a.db.QueryRowContext(ctx,
		"UPDATE api_keys SET revoked=1 WHERE id=$1 RETURNING key_hash", keyID).Scan(&keyHash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return keyHash, err
}

func (a *accounts) ListAPIKeys(ctx context.Context, userID string) ([]*APIKey, error) {
	query := "SELECT " + apiKeyColumns + " FROM api_keys"
	var args []any
	if userID != "" {
		query += " WHERE user_id=$1"
		args = append(args, userID)
	}
	query += " ORDER BY created_at DESC"
	rows, err := a.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []*APIKey{}
	for rows.Next() {
		k, err := a.scanAPIKey(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, k)
	}
	return list, rows.Err()
}

func (a *accounts) ValidateAPIKey(ctx context.Context, plain string) (*User, error) {
	k, err := a.scanAPIKey(a.db.QueryRowContext(ctx,
		"SELECT "+apiKeyColumns+" FROM api_keys WHERE key_hash=$1", HashToken(plain)))
	if err != nil || k.Revoked {
		return nil, ErrInvalid
	}
	if !k.ExpiresAt.IsZero() && time.Now().UTC().After(k.ExpiresAt) {
		return nil, ErrInvalid
	}
	u, err := a.GetUser(ctx, k.UserID)
	if err != nil || u.Disabled {
		return nil, ErrInvalid
	}
	return u, nil
}

// ---------- 过期数据机会式清理 ----------

// CleanupExpired 删除过期会话，返回删除总行数。
// 时间戳列在 PG 上用 ::timestamptz 转换；SQLite 取 RFC3339 前 19 位（秒级）比较，
// 规避小数秒格式不一时字符串排序歧义。
func (a *accounts) CleanupExpired(ctx context.Context, now time.Time) (int64, error) {
	var total int64
	cutoff := now.UTC().Format(time.RFC3339Nano)
	sessionSQL := "DELETE FROM sessions WHERE expires_at::timestamptz < $1"
	if !a.pg {
		sessionSQL = "DELETE FROM sessions WHERE datetime(substr(expires_at,1,19)) < datetime(substr($1,1,19))"
	}
	res, err := a.db.ExecContext(ctx, sessionSQL, cutoff)
	if err != nil {
		return total, err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		total += n
	}
	return total, nil
}

// maybeCleanupExpired 限频执行机会式清理：仅在注册/登录/发验证码等写流量路径调用，
// 无流量时不产生任何 SQL（不做后台轮询，兼容 Neon 空载自动休眠纪律）。
func (a *accounts) maybeCleanupExpired(ctx context.Context) {
	nowNano := time.Now().UnixNano()
	last := a.lastCleanup.Load()
	if nowNano-last < int64(cleanupMinInterval) {
		return
	}
	if !a.lastCleanup.CompareAndSwap(last, nowNano) {
		return
	}
	if _, err := a.CleanupExpired(ctx, time.Now()); err != nil {
		slog.Warn("auth expired rows cleanup failed", "err", err)
	}
}
