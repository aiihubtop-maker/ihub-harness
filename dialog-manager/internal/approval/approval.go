// Package approval 审批待确认状态：审批由执行层（AgentPlatform）
// 返回 needs_approval 提出，DM 只挂起待确认决策，用户确认后带
// approved=true 重执行，不可跳过；DM 不决定是否需要审批。
package approval

import (
	"bytes"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"ihub-agents/dialog-manager/internal/persist"
	"ihub-agents/dialog-manager/internal/session"
)

const (
	StatusPending    = "pending"
	StatusProcessing = "processing"
	StatusApproved   = "approved"
	StatusRejected   = "rejected"
)

var (
	ErrNotFound         = errors.New("approval not found or expired")
	ErrAlreadyHandled   = errors.New("approval already processing or handled")
	ErrArgsHashMismatch = errors.New("approval args_hash mismatch")
)

type Pending struct {
	ID             string
	SessionID      string
	UserID         string
	Input          string
	MessageID      string      // 原审批卡片消息（reply_to 因果指针）
	RunID          string      // 原 run_id（恢复执行 parent_run_id）
	Decision       DecisionMap // routeDecision 原样保存（审批恢复时解析）
	ToolOrIntent   string
	ActionSnapshot map[string]any
	ArgsHash       string
	StateContext   map[string]any
	RequestedBy    string
	ApproverRoles  []string
	OperationID    string
	Status         string
	ApprovedBy     string
	ExpiresAt      time.Time
	CreatedAt      time.Time
}

type Store struct {
	mu      sync.Mutex
	pending map[string]*Pending
	repo    *persist.RelationalPG
}

func New() *Store { return &Store{pending: map[string]*Pending{}} }

// SetRelationalRepo 绑定正规 PG 关系表行级持久化后端（approvals 表）。
func (s *Store) SetRelationalRepo(r *persist.RelationalPG) {
	s.mu.Lock()
	s.repo = r
	s.mu.Unlock()
}

// LoadFromRepo 从 approvals 表加载未过期的审批单。
func (s *Store) LoadFromRepo() error {
	s.mu.Lock()
	r := s.repo
	s.mu.Unlock()
	if r == nil {
		return nil
	}
	rows, err := r.LoadApprovals()
	if err != nil {
		return err
	}
	loaded := make(map[string]*Pending, len(rows))
	for _, ar := range rows {
		var p Pending
		if len(ar.Payload) > 0 && json.Unmarshal(ar.Payload, &p) == nil && p.ID != "" {
			loaded[p.ID] = &p
		}
	}
	s.mu.Lock()
	s.pending = loaded
	s.mu.Unlock()
	return nil
}

func approvalRow(p *Pending) persist.ApprovalRow {
	payload, _ := json.Marshal(p)
	var exp *time.Time
	if !p.ExpiresAt.IsZero() {
		t := p.ExpiresAt
		exp = &t
	}
	return persist.ApprovalRow{
		ID:        p.ID,
		SessionID: p.SessionID,
		Status:    p.Status,
		ExpiresAt: exp,
		Payload:   payload,
	}
}

// applyLocked 在持锁状态下执行变更并由调用方精确写单行。
func (s *Store) applyLocked(mutate func() error) error {
	return mutate()
}

func (s *Store) Create(p *Pending) *Pending {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 默认值在重试前固定，冲突重放沿用同一审批单/操作 ID。
	if p.ID == "" {
		p.ID = "apr_" + session.NewID()
	}
	if p.OperationID == "" {
		p.OperationID = "op_" + session.NewID()
	}
	if p.Status == "" {
		p.Status = StatusPending
	}
	p.CreatedAt = time.Now()
	if p.ExpiresAt.IsZero() {
		p.ExpiresAt = p.CreatedAt.Add(30 * time.Minute)
	}
	_ = s.applyLocked(func() error {
		s.pending[p.ID] = p
		if s.repo != nil {
			_ = s.repo.UpsertApproval(approvalRow(p), false)
		}
		return nil
	})
	return p
}

// Peek 查看挂起审批但不消费（用于校验权限、过期与 args_hash）。
func (s *Store) Peek(id string) (*Pending, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.pending[id]
	if !ok {
		return nil, false
	}
	if !p.ExpiresAt.IsZero() && time.Now().After(p.ExpiresAt) {
		// 过期清理是写操作；未过期的纯读取不进入写路径，避免读操作额外加载/写入。
		_ = s.applyLocked(func() error {
			cur, exists := s.pending[id]
			if exists && !cur.ExpiresAt.IsZero() && time.Now().After(cur.ExpiresAt) {
				delete(s.pending, id)
				if s.repo != nil {
					_ = s.repo.DeleteApproval(id)
				}
			}
			return nil
		})
		return nil, false
	}
	cp := *p
	return &cp, true
}

// Claim 原子将审批单由 pending 转为 processing，并校验摘要。
// 并发批准/拒绝只有一个成功；校验失败不消耗审批单；
// 多副本冲突重放后会基于远端最新状态返回 ErrAlreadyHandled。
func (s *Store) Claim(id, argsHash, approvedBy string) (*Pending, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var (
		out       *Pending
		domainErr error
	)
	perr := s.applyLocked(func() error {
		out = nil
		domainErr = nil
		p, ok := s.pending[id]
		if !ok {
			domainErr = ErrNotFound
			return nil
		}
		if !p.ExpiresAt.IsZero() && time.Now().After(p.ExpiresAt) {
			delete(s.pending, id)
			if s.repo != nil {
				_ = s.repo.DeleteApproval(id)
			}
			domainErr = ErrNotFound
			return nil
		}
		if p.Status != StatusPending {
			domainErr = ErrAlreadyHandled
			return nil
		}
		if argsHash != "" && (p.ArgsHash == "" || p.ArgsHash != argsHash) {
			domainErr = ErrArgsHashMismatch
			return nil
		}
		p.Status = StatusProcessing
		p.ApprovedBy = approvedBy
		if s.repo != nil {
			claimed, err := s.repo.ClaimApproval(id, approvalRow(p).Payload)
			if err != nil {
				return err
			}
			if !claimed {
				p.Status = StatusPending
				p.ApprovedBy = ""
				domainErr = ErrAlreadyHandled
				return nil
			}
		}
		cp := *p
		out = &cp
		return nil
	})
	if perr != nil {
		return nil, perr
	}
	if domainErr != nil {
		return nil, domainErr
	}
	return out, nil
}

// Complete 将处理中的审批单置为终态（approved / rejected）。
func (s *Store) Complete(id, status string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	perr := s.applyLocked(func() error {
		changed = false
		p, ok := s.pending[id]
		if !ok || p.Status != StatusProcessing {
			return nil
		}
		p.Status = status
		if s.repo != nil {
			if err := s.repo.UpsertApproval(approvalRow(p), true); err != nil {
				return err
			}
		}
		changed = true
		return nil
	})
	return perr == nil && changed
}

// AttachMeta 绑定原卡片消息与来源 run（用于 reply_to 与 parent_run_id）。
func (s *Store) AttachMeta(id, messageID, runID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.applyLocked(func() error {
		if p, ok := s.pending[id]; ok {
			if messageID != "" {
				p.MessageID = messageID
			}
			if runID != "" {
				p.RunID = runID
			}
			if s.repo != nil {
				_ = s.repo.UpsertApproval(approvalRow(p), false)
			}
		}
		return nil
	})
}

// Release 执行失败时把处理中的审批单还原为 pending，供重试恢复。
func (s *Store) Release(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	perr := s.applyLocked(func() error {
		changed = false
		p, ok := s.pending[id]
		if !ok || p.Status != StatusProcessing {
			return nil
		}
		p.Status = StatusPending
		p.ApprovedBy = ""
		if s.repo != nil {
			if err := s.repo.UpsertApproval(approvalRow(p), false); err != nil {
				return err
			}
		}
		changed = true
		return nil
	})
	return perr == nil && changed
}

// DecisionMap 经过审批挂起和重启恢复后仍需保留扩展参数中的整数精度。
type DecisionMap map[string]any

func (d *DecisionMap) UnmarshalJSON(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	return decoder.Decode((*map[string]any)(d))
}
