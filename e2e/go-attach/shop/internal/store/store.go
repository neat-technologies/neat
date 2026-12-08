// Package store holds the orders database: a SQLite file opened through database/sql.
package store

import (
	"context"
	"database/sql"
	"errors"
	"time"

	_ "modernc.org/sqlite"
)

// Order is one row of the orders table.
type Order struct {
	ID        int64     `json:"id"`
	SKU       string    `json:"sku"`
	Quantity  int       `json:"quantity"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"created_at"`
}

// ErrNotFound is returned when an order id has no row.
var ErrNotFound = errors.New("order not found")

// Store wraps the database handle.
type Store struct {
	db *sql.DB
}

// Open opens (and if needed creates) the orders database at path.
func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS orders (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		sku TEXT NOT NULL,
		quantity INTEGER NOT NULL,
		status TEXT NOT NULL,
		created_at TEXT NOT NULL
	)`); err != nil {
		return nil, err
	}
	return &Store{db: db}, nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

// List returns the most recent orders, newest first.
func (s *Store) List(ctx context.Context, limit int) ([]Order, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, sku, quantity, status, created_at FROM orders ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Order
	for rows.Next() {
		o, err := scanOrder(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// Get returns one order by id.
func (s *Store) Get(ctx context.Context, id int64) (Order, error) {
	row := s.db.QueryRowContext(ctx, `SELECT id, sku, quantity, status, created_at FROM orders WHERE id = ?`, id)
	o, err := scanOrder(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Order{}, ErrNotFound
	}
	return o, err
}

// Insert stores a new order and returns its id.
func (s *Store) Insert(ctx context.Context, sku string, qty int, status string) (int64, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO orders (sku, quantity, status, created_at) VALUES (?, ?, ?, ?)`,
		sku, qty, status, time.Now().UTC().Format(time.RFC3339))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// Total returns what an order cost, in cents.
//
// This reads a total_cents column the orders table never got: the schema in Open has
// no such column, so every call fails. It is the failure path the e2e drives.
func (s *Store) Total(ctx context.Context, id int64) (int64, error) {
	var cents int64
	err := s.db.QueryRowContext(ctx, `SELECT total_cents FROM orders WHERE id = ?`, id).Scan(&cents)
	return cents, err
}

type scanner interface{ Scan(dest ...any) error }

func scanOrder(r scanner) (Order, error) {
	var o Order
	var created string
	if err := r.Scan(&o.ID, &o.SKU, &o.Quantity, &o.Status, &created); err != nil {
		return Order{}, err
	}
	o.CreatedAt, _ = time.Parse(time.RFC3339, created)
	return o, nil
}
