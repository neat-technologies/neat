package store

type DB struct{}

func Open() *DB {
	platform() // two build-tagged definitions: unresolved
	return newDB()
}

func newDB() *DB { return &DB{} }

func (d *DB) Close() {}
