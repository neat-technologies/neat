package main

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"go.mongodb.org/mongo-driver/mongo"
)

func sessions() *redis.Client {
	return redis.NewClient(&redis.Options{Addr: "session-cache:6379"})
}

func shards() *redis.ClusterClient {
	return redis.NewClusterClient(&redis.ClusterOptions{Addrs: []string{"shard-a:6379", "shard-b:6379"}})
}

func loadOrder(ctx context.Context, pool *pgxpool.Pool, id int) error {
	row := pool.QueryRow(ctx, "SELECT id, total FROM orders WHERE id = $1", id)
	var total int
	return row.Scan(&id, &total)
}

func audit(ctx context.Context, conn *pgx.Conn) error {
	batch := &pgx.Batch{}
	batch.Queue("INSERT INTO audit_log (actor, action) VALUES ($1, $2)", "gateway", "login")
	return conn.SendBatch(ctx, batch).Close()
}

func events(client *mongo.Client) *mongo.Collection {
	return client.Database("gateway").Collection("events")
}
