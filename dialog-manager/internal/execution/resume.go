package execution

import (
	"encoding/json"
	"time"
)

const resumeQueued = "resume_queued"

// QueueResume reserves capacity and records the child before consuming the pending marker.
func (s *Store) QueueResume(child RunRecord) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	queued := false
	err := s.applyLocked(func() error {
		queued = false
		parent := s.runs[child.ParentRunID]
		if parent == nil || parent.ResumedOnce || parent.Canceled || s.activeBg >= s.maxBackground || child.RunID == "" || s.runs[child.RunID] != nil {
			return nil
		}
		child.SessionID, child.UserID = parent.SessionID, parent.UserID
		child.Input = parent.Input
		child.Status, child.ResponseMode, child.Background = resumeQueued, "background", true
		child.CreatedAt = time.Now()
		child.UpdatedAt = child.CreatedAt
		if s.repo != nil {
			raw, err := json.Marshal(child)
			if err != nil {
				return err
			}
			ok, err := s.repo.QueueResume(parent.RunID, child.RunID, child.MessageID, child.Deadline, raw)
			if err != nil || !ok {
				return err
			}
		}
		s.activeBg++
		s.insertLocked(&child, child.CreatedAt)
		parent.ResumedOnce = true
		for _, ev := range s.events {
			if ev.RunID == parent.RunID {
				ev.ResumePending = false
			}
		}
		queued = true
		return nil
	})
	return queued && err == nil, err
}

func (s *Store) QueuedResumes() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var ids []string
	for _, rec := range s.runs {
		if rec.Status == resumeQueued && !rec.Terminal && !rec.Canceled {
			ids = append(ids, rec.RunID)
		}
	}
	return ids
}

func (s *Store) StartQueuedResume(id string) (RunRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var rec RunRecord
	err := s.applyLocked(func() error {
		rec = RunRecord{}
		child := s.runs[id]
		if child == nil || child.Status != resumeQueued || child.Terminal || child.Canceled {
			return nil
		}
		if s.repo != nil {
			ok, err := s.repo.StartQueuedResume(id)
			if err != nil || !ok {
				return err
			}
		}
		child.Status = "running"
		rec = *child
		return nil
	})
	return rec, rec.RunID != "" && err == nil, err
}
