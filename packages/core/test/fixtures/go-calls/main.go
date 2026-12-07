// Each call here is either one the Go resolver must resolve, or one it must leave alone.
package main

import (
	"fmt"

	"example.com/shop/store"
	st "example.com/shop/store"
)

type Server struct{ db *store.DB }

type Wrapped struct{ Server }

type Handler interface{ Serve() }

func (s *Server) Start() {
	s.route() // own receiver, method declared on Server -> Server.route
	s.missing()
}

func (s *Server) route() {}

func main() {
	db := store.Open() // import binding -> store.Open
	_ = st.Open()      // aliased binding -> store.Open
	helper()           // same package, another file -> helper
	srv := &Server{db: db}
	srv.Start() // local bound once to a Server literal -> Server.Start
	var h Handler
	h.Serve() // interface: unresolved
	w := Wrapped{}
	w.route() // promoted from the embedded Server: unresolved
	fmt.Println("x")
}

func shadowed() {
	store := &Server{}
	store.Start() // the local shadows the import: Server.Start, never store.Start
	helper := func() {}
	helper() // a local function value shadows the package function: unresolved
}

func rebound(s *Server) {
	s.Start() // a parameter, not the receiver: unresolved
}
