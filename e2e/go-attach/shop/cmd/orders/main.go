// Command orders is the shop's order API. It stores orders in SQLite and asks the
// inventory service to reserve stock before it accepts one.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"example.com/shop/internal/store"
)

type server struct {
	db     *store.Store
	client *http.Client
}

func main() {
	addr := envOr("ORDERS_ADDR", "127.0.0.1:18081")
	db, err := store.Open(envOr("ORDERS_DB", "orders.db"))
	if err != nil {
		log.Fatalf("open db: %v", err)
	}
	defer db.Close()
	s := &server{db: db, client: &http.Client{Timeout: 5 * time.Second}}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /orders", s.listOrders)
	mux.HandleFunc("GET /orders/{id}", s.getOrder)
	mux.HandleFunc("POST /orders", s.createOrder)
	mux.HandleFunc("GET /orders/{id}/receipt", s.orderReceipt)

	log.Printf("orders listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}

func (s *server) healthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *server) listOrders(w http.ResponseWriter, r *http.Request) {
	orders, err := s.db.List(r.Context(), 50)
	if err != nil {
		httpError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, orders)
}

func (s *server) getOrder(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		httpError(w, http.StatusBadRequest, err)
		return
	}
	o, err := s.db.Get(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		httpError(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		httpError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, o)
}

type createReq struct {
	SKU      string `json:"sku"`
	Quantity int    `json:"quantity"`
}

func (s *server) createOrder(w http.ResponseWriter, r *http.Request) {
	var req createReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.SKU == "" || req.Quantity <= 0 {
		httpError(w, http.StatusBadRequest, fmt.Errorf("want {sku, quantity>0}"))
		return
	}
	if err := s.reserve(r.Context(), req.SKU, req.Quantity); err != nil {
		httpError(w, http.StatusConflict, err)
		return
	}
	id, err := s.db.Insert(r.Context(), req.SKU, req.Quantity, "reserved")
	if err != nil {
		httpError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]int64{"id": id})
}

// reserve asks the inventory service to hold stock for an order.
func (s *server) reserve(ctx context.Context, sku string, qty int) error {
	body, _ := json.Marshal(map[string]any{"sku": sku, "quantity": qty})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1:18082/reserve", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("inventory refused %s x%d: %s", sku, qty, resp.Status)
	}
	return nil
}

func (s *server) orderReceipt(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		httpError(w, http.StatusBadRequest, err)
		return
	}
	o, err := s.db.Get(r.Context(), id)
	if err != nil {
		httpError(w, http.StatusNotFound, err)
		return
	}
	total, err := s.db.Total(r.Context(), id)
	if err != nil {
		httpError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"order": o, "total_cents": total})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func httpError(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
