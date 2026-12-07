import { describe, it, expect } from 'vitest'
import { railsModelEndpointsFromFile, railsSchemaEndpointsFromFile } from '../src/extract/calls/activerecord.js'
import { laravelMigrationEndpointsFromFile, laravelModelEndpointsFromFile } from '../src/extract/calls/eloquent.js'
import { socketEndpointsFromFile } from '../src/extract/calls/socket.js'

// #1821: each data-axis extractor parses only its own language. Handing a TypeScript file
// to tree-sitter-ruby aborted a whole `neat security scan` on hoppscotch: its `<<variable>>`
// syntax reads as Ruby heredocs and overflows the Ruby scanner's state, and a native abort
// can't be caught. A file of another language returns nothing before any parser runs.

const file = (p: string, content: string) => ({ path: p, content })

describe('data-axis extractors parse only their own language', () => {
  it('Rails schema and model extraction skip a non-.rb file, even one that reads like Rails', () => {
    const schema = 'ActiveRecord::Schema.define(version: 1) do\n  create_table "users" do |t|\n    t.string "email"\n  end\nend\n'
    const model = 'class User < ApplicationRecord\n  self.table_name = "people"\nend\n'
    expect(railsSchemaEndpointsFromFile(file('db/schema.ts', schema) as never, '.')).toEqual([])
    expect(railsModelEndpointsFromFile(file('app/models/user.ts', model) as never, '.')).toEqual([])
    // A TypeScript file with Hoppscotch-style <<variable>> templating, the #1821 trigger shape.
    const ts = 'const url = "<<baseURL>>/users/<<userId>>"\nif (path.startsWith("<<")) { cut(path) }\n'
    expect(railsModelEndpointsFromFile(file('src/mock.service.ts', ts) as never, '.')).toEqual([])
    // The same content still parses in a .rb file.
    expect(railsSchemaEndpointsFromFile(file('db/schema.rb', schema) as never, '.').length).toBeGreaterThan(0)
    expect(railsModelEndpointsFromFile(file('app/models/user.rb', model) as never, '.').length).toBeGreaterThan(0)
  })

  it('Laravel migration and model extraction skip a non-.php file', () => {
    const migration = "<?php\nSchema::create('users', function (Blueprint $table) {\n  $table->string('email');\n});\n"
    const model = "<?php\nclass User extends Model {\n  protected $table = 'people';\n}\n"
    expect(laravelMigrationEndpointsFromFile(file('database/migrations/x.ts', migration) as never, '.')).toEqual([])
    expect(laravelModelEndpointsFromFile(file('app/Models/User.ts', model) as never, '.')).toEqual([])
    expect(laravelMigrationEndpointsFromFile(file('database/migrations/x.php', migration) as never, '.').length).toBeGreaterThan(0)
  })

  it('Python socket extraction skips a non-.py file', () => {
    const py = 'import socket\ns = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\ns.connect(("db", 5432))\n'
    expect(socketEndpointsFromFile(file('client.ts', py) as never, '.')).toEqual([])
  })
})
