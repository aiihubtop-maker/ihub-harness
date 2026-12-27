package execution

import (
	"context"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

// Deadlines 基于 Redis ZSET 的在途执行截止队列（{env}:dialog:deadlines）。
type Deadlines struct {
	client *redis.Client
	key    string
	ctx    context.Context
}

func NewDeadlines(client *redis.Client, env string) *Deadlines {
	return &Deadlines{
		client: client,
		key:    fmt.Sprintf("%s:dialog:deadlines", env),
		ctx:    context.Background(),
	}
}

func (d *Deadlines) Schedule(runID string, deadline time.Time) error {
	if runID == "" || deadline.IsZero() {
		return nil
	}
	return d.client.ZAdd(d.ctx, d.key, redis.Z{
		Score:  float64(deadline.UnixMilli()),
		Member: runID,
	}).Err()
}

func (d *Deadlines) Remove(runID string) error {
	return d.client.ZRem(d.ctx, d.key, runID).Err()
}

func (d *Deadlines) Due(now time.Time, limit int64) ([]string, error) {
	if limit <= 0 {
		limit = 200
	}
	return d.client.ZRangeByScore(d.ctx, d.key, &redis.ZRangeBy{
		Min:   "-inf",
		Max:   fmt.Sprintf("%d", now.UnixMilli()),
		Count: limit,
	}).Result()
}
