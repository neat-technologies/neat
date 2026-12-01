package main

import (
	"net/http"

	"github.com/gorilla/mux"
)

func main() {
	r := mux.NewRouter()
	r.HandleFunc("/users", listUsers).Methods("GET")
	r.HandleFunc("/users/{id:[0-9]+}", getUser).Methods(http.MethodGet, http.MethodDelete)
	r.HandleFunc("/users/{id}/name", renameUser).Methods("PUT")
	r.Handle("/health", http.HandlerFunc(health))
	r.Methods("POST").Path("/users").HandlerFunc(createUser)

	admin := r.PathPrefix("/admin").Subrouter()
	admin.HandleFunc("/stats", stats).Methods("GET")
	audit := admin.PathPrefix("/audit").Subrouter()
	audit.HandleFunc("/{day}", auditDay).Methods("GET")

	// Not read: a subtree match with no route of its own, and a computed path.
	r.PathPrefix("/static/").Handler(http.FileServer(http.Dir("./static")))
	r.HandleFunc(dynamicPath(), health)

	http.ListenAndServe(":8080", r)
}

// The default ServeMux in the same file is net/http's, not gorilla's.
func metrics() {
	http.HandleFunc("/metrics", health)
}
