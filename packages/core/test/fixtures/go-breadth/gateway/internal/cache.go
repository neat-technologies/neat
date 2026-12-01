package internal

import "strings"

type cache struct{}

func (c *cache) Get(key string) string { return strings.ToUpper(key) }

// Not read: this file imports neither net/http nor resty, so Get is just a method.
func lookup(c *cache) string {
	return c.Get("http://users/users")
}
