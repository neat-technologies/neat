// Command inventory holds stock levels in memory and reserves stock for orders.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"sync"
)

type inventory struct {
	mu    sync.Mutex
	stock map[string]int
}

func main() {
	addr := os.Getenv("INVENTORY_ADDR")
	if addr == "" {
		addr = "127.0.0.1:18082"
	}
	inv := &inventory{stock: map[string]int{"tea": 100, "mug": 20, "kettle": 3}}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, "ok") })
	mux.HandleFunc("GET /stock/{sku}", inv.getStock)
	mux.HandleFunc("POST /reserve", inv.reserve)

	log.Printf("inventory listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}

func (inv *inventory) getStock(w http.ResponseWriter, r *http.Request) {
	sku := r.PathValue("sku")
	inv.mu.Lock()
	n, ok := inv.stock[sku]
	inv.mu.Unlock()
	if !ok {
		http.Error(w, "unknown sku", http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"sku": sku, "available": n})
}

func (inv *inventory) reserve(w http.ResponseWriter, r *http.Request) {
	var req struct {
		SKU      string `json:"sku"`
		Quantity int    `json:"quantity"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	inv.mu.Lock()
	defer inv.mu.Unlock()
	if inv.stock[req.SKU] < req.Quantity {
		http.Error(w, "out of stock", http.StatusConflict)
		return
	}
	inv.stock[req.SKU] -= req.Quantity
	_ = json.NewEncoder(w).Encode(map[string]any{"sku": req.SKU, "left": inv.stock[req.SKU]})
}
