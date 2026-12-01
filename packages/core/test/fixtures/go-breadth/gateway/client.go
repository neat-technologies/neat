package main

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-resty/resty/v2"
)

const usersBase = "http://users"

type gateway struct {
	client *http.Client
}

// The package helper with a literal URL.
func listUsers() (*http.Response, error) {
	return http.Get("http://users/users")
}

// A client the struct declares, and a URL built from a constant and a runtime id.
func (g *gateway) getUser(id string) (*http.Response, error) {
	return g.client.Get(usersBase + "/users/" + id)
}

// A request that reaches Do.
func (g *gateway) renameUser(ctx context.Context, id string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, fmt.Sprintf("http://users/users/%s/name", id), strings.NewReader("{}"))
	if err != nil {
		return err
	}
	_, err = g.client.Do(req)
	return err
}

// A resty request chain.
func deleteUser(id string) error {
	_, err := resty.New().R().SetHeader("Accept", "application/json").Delete("http://users/users/" + id)
	return err
}

// Not read: the request is built and never sent.
func unsent() {
	req, _ := http.NewRequest("POST", "http://users/never-sent", nil)
	_ = req
}

// Not read: the host only exists at runtime.
func runtimeHost(base string) {
	http.Get(base + "/users/health")
}
