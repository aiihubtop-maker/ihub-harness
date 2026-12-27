package approval

import (
	"errors"
	"testing"
	"time"
)

func TestClaimCompleteAndRelease(t *testing.T) {
	st := New()
	id := st.Create(&Pending{
		SessionID: "s-1",
		UserID:    "u-1",
		ArgsHash:  "hash-1",
		ExpiresAt: time.Now().Add(time.Minute),
	}).ID

	// args_hash 不匹配不能消耗审批单。
	if _, err := st.Claim(id, "wrong-hash", "u-1"); !errors.Is(err, ErrArgsHashMismatch) {
		t.Fatalf("expected ErrArgsHashMismatch, got %v", err)
	}

	// 首次正确 Claim 成功并置为 processing。
	claimed, err := st.Claim(id, "hash-1", "u-1")
	if err != nil {
		t.Fatalf("Claim failed: %v", err)
	}
	if claimed.Status != StatusProcessing || claimed.ApprovedBy != "u-1" {
		t.Fatalf("unexpected claimed state: %+v", claimed)
	}

	// 重复 Claim 应返回 ErrAlreadyHandled。
	if _, err := st.Claim(id, "hash-1", "u-2"); !errors.Is(err, ErrAlreadyHandled) {
		t.Fatalf("expected ErrAlreadyHandled, got %v", err)
	}

	// Release 后可重新认领。
	if !st.Release(id) {
		t.Fatal("Release should succeed from processing")
	}
	if _, err := st.Claim(id, "hash-1", "u-1"); err != nil {
		t.Fatalf("re-Claim after Release failed: %v", err)
	}

	// Complete 置为终态后不能再 Release。
	if !st.Complete(id, StatusApproved) {
		t.Fatal("Complete should succeed from processing")
	}
	if st.Release(id) {
		t.Fatal("Release should fail after Complete")
	}
}

func TestClaimExpiredApproval(t *testing.T) {
	st := New()
	id := st.Create(&Pending{
		SessionID: "s-1",
		UserID:    "u-1",
		ExpiresAt: time.Now().Add(-time.Second),
	}).ID
	if _, err := st.Claim(id, "", "u-1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for expired approval, got %v", err)
	}
}
