package ratelimit

import (
	"fmt"
	"testing"
	"time"
)

func TestAllowWithRateBurstAndIsolation(t *testing.T) {
	l := New(1, 2)

	if !l.AllowWithRate("u1:/a", 1, 2) {
		t.Fatal("first request should pass")
	}
	if !l.AllowWithRate("u1:/a", 1, 2) {
		t.Fatal("second request within burst should pass")
	}
	if l.AllowWithRate("u1:/a", 1, 2) {
		t.Fatal("third request exceeding burst should be rejected")
	}
	if !l.AllowWithRate("u2:/a", 1, 2) {
		t.Fatal("independent key should not be affected")
	}
}

func TestSweepRemovesIdleBuckets(t *testing.T) {
	l := New(10, 10)
	stale := time.Now().Add(-bucketIdleTTL - time.Second)
	for i := 0; i < sweepTriggerCount; i++ {
		l.buckets[fmt.Sprintf("stale-%d", i)] = &bucket{tokens: 10, last: stale}
	}
	l.lastSweep = time.Now().Add(-sweepMinInterval - time.Second)

	if !l.AllowWithRate("fresh", 10, 10) {
		t.Fatal("fresh key should pass")
	}
	if got := len(l.buckets); got != 1 {
		t.Fatalf("expected only fresh bucket after sweep, got %d", got)
	}
}
