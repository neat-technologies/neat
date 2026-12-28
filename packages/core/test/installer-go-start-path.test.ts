import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { goInstaller } from '../src/installers/go.js'
import { otelcCoverage } from '../src/installers/go-otelc-coverage.js'
import {
  OTELC,
  OTELC_INSTALL,
  otelcInstall,
  withOtelcBuildIgnored,
  goStartPathReport,
  moduleGoVersion,
  planGoStartFile,
  planGoStartPath,
  restoreGoStartPath,
} from '../src/installers/go-start-path.js'

// ADR-322, sdk-install.md "Go": the Go start path is the build. Fixtures are trimmed
// copies of real repos: build files, go.mod and the source files that import the
// libraries in question are verbatim; the rest of each repo is left out.
//   go-clean-template  evrone/go-clean-template @ 6ec2e3e  (Fiber v3 + native pgx: not covered; cross-compiling RUN)
//   ecom               sikozonpc/ecom @ 6cc2207             (golang:1.22.0 image, go 1.22 module)
//   go-gin-example     eddycjy/go-gin-example @ 4f5174c     (golang:latest, gin + gorm + redigo)
//   go-rest-api        qiangxue/go-rest-api @ c310133       (Makefile with make variables; cmd/server/Dockerfile on golang:alpine)
//   lunar              dimiro1/lunar @ c395ad3               (net/http + database/sql on golang:1.26-alpine: covered, placed)

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'go-start-path')
const BIN = '"$(go env GOPATH | cut -d: -f1)/bin/otelc"'

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-go-start-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function copyFixture(name: string): Promise<string> {
  const to = path.join(dir, name)
  await fs.cp(path.join(FIXTURES, name), to, { recursive: true })
  return to
}

describe('the pinned otelc', () => {
  it('is installed by exact version, checked by the Go checksum database, for the build host', () => {
    expect(OTELC.version).toBe('v1.3.0')
    expect(OTELC_INSTALL).toBe(
      'GOOS= GOARCH= GOBIN="$(go env GOPATH | cut -d: -f1)/bin" GOFLAGS=-mod=mod GOSUMDB=sum.golang.org go install go.opentelemetry.io/otelc/tool/cmd/otelc@v1.3.0',
    )
    expect(OTELC.moduleSum).toMatch(/^h1:[A-Za-z0-9+/]{43}=$/)
  })

  it('reads the newer of go.mod go and toolchain lines', () => {
    expect(moduleGoVersion('module m\n\ngo 1.22\n')).toEqual([1, 22])
    expect(moduleGoVersion('module m\n\ngo 1.22.0\n\ntoolchain go1.26.3\n')).toEqual([1, 26])
    expect(moduleGoVersion('module m\n')).toBeUndefined()
  })
})

describe('Dockerfile builds', () => {
  it('rewrites a cross-compiling multi-stage build and names the service in the final stage (go-clean-template)', async () => {
    const root = await copyFixture('go-clean-template')
    const file = path.join(root, 'Dockerfile')
    const before = await fs.readFile(file, 'utf8')
    const res = planGoStartFile(before, { file, kind: 'dockerfile', moduleGo: [1, 27], service: 'go-clean-template' })
    expect(res.unplaced).toEqual([])
    expect(res.placed).toBe(1)
    const after = res.text!
    const lines = after.split('\n')
    const install = lines.findIndex((l) => l.includes('go install go.opentelemetry.io/otelc'))
    expect(lines[install]).toBe(`RUN ${OTELC_INSTALL}`)
    expect(lines[install + 1]).toBe('RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \\')
    expect(lines[install + 2]).toBe(`    ${BIN} go build -tags migrate -o /bin/app ./cmd/app`)
    const scratch = lines.indexOf('FROM scratch')
    expect(lines.slice(scratch + 1, scratch + 3)).toEqual([
      '# Added by neat (ADR-322): the name this service reports its spans under.',
      'ENV OTEL_SERVICE_NAME=go-clean-template',
    ])
    // Nothing else moved.
    expect(restoreGoStartPath(after)).toBe(before)
    // Every edit is listed with its file and line.
    expect(res.edits.map((e) => [path.basename(e.file), e.before, e.after])).toEqual([
      ['Dockerfile', 'line 18: (new line)', `line 18: RUN ${OTELC_INSTALL}`],
      ['Dockerfile', 'line 19: go build -tags migrate -o /bin/app ./cmd/app', `line 19: ${BIN} go build -tags migrate -o /bin/app ./cmd/app`],
      ['Dockerfile', 'line 23: (new line)', 'line 23: ENV OTEL_SERVICE_NAME=go-clean-template'],
    ])
    // A second pass changes nothing.
    const again = planGoStartFile(after, { file, kind: 'dockerfile', moduleGo: [1, 27], service: 'go-clean-template' })
    expect(again.text).toBeNull()
    expect(again.carried).toBe(1)
  })

  it('leaves a golang:latest build unplaced: the tag pins no Go version (go-gin-example)', async () => {
    const root = await copyFixture('go-gin-example')
    const file = path.join(root, 'Dockerfile')
    const res = planGoStartFile(await fs.readFile(file, 'utf8'), { file, kind: 'dockerfile', moduleGo: [1, 13], service: 'go-gin-example' })
    expect(res.text).toBeNull()
    expect(res.unplaced.map((u) => [u.line, u.reason])).toEqual([
      [6, "the golang image tag doesn't pin a Go version; otelc v1.3.0 needs a Go 1.26 or later toolchain"],
    ])
  })

  it('places a pinned golang:1.26 build whatever go.mod says: otelc needs the toolchain, not the go line', () => {
    const res = planGoStartFile('FROM golang:1.26-alpine AS b\nRUN go build -o /app .\nFROM alpine\n', {
      file: '/m/Dockerfile',
      kind: 'dockerfile',
      moduleGo: [1, 13],
      service: 'svc',
    })
    expect(res.placed).toBe(1)
  })

  it('leaves a build on Go below 1.26 unplaced, with the reason (ecom)', async () => {
    const root = await copyFixture('ecom')
    const file = path.join(root, 'Dockerfile')
    const res = planGoStartFile(await fs.readFile(file, 'utf8'), { file, kind: 'dockerfile', moduleGo: [1, 22], service: 'ecom' })
    expect(res.text).toBeNull()
    expect(res.unplaced).toEqual([
      {
        file,
        line: 12,
        command: 'RUN CGO_ENABLED=0 GOOS=linux go build -o /api ./cmd/main.go',
        reason: 'the build stage is Go 1.22; otelc v1.3.0 needs a Go 1.26 or later toolchain',
      },
    ])
  })

  const dockerCase = (text: string, moduleGo: [number, number] = [1, 26]) =>
    planGoStartFile(text, { file: '/m/Dockerfile', kind: 'dockerfile', moduleGo, service: 'svc' })

  it('lists chained, exec-form, heredoc and prefixed builds as unplaced', () => {
    const res = dockerCase(
      [
        'FROM golang:1.26 AS build',
        'RUN go mod download && go build -o /app .',
        'RUN ["go", "build", "-o", "/app", "."]',
        'RUN <<EOF',
        'go build -o /app .',
        'EOF',
        'RUN cd cmd/api; go build -o /app',
        'RUN time go build -o /app .',
        'FROM scratch',
      ].join('\n'),
    )
    expect(res.text).toBeNull()
    expect(res.unplaced.map((u) => [u.line, u.reason])).toEqual([
      [2, 'the build is chained with another command'],
      [3, 'exec-form RUN'],
      [4, 'heredoc RUN'],
      [7, 'the build is chained with another command'],
      [8, 'something other than VAR=value runs before go build'],
    ])
  })

  it('carries RUN flags onto the install line and keeps command substitutions in arguments', () => {
    const res = dockerCase(
      [
        'FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build',
        'RUN --mount=type=cache,target=/root/.cache/go-build GOARCH=$TARGETARCH go build -ldflags "-X main.v=$(cat VERSION)" -o /app ./cmd/api',
        'FROM gcr.io/distroless/static',
        'COPY --from=build /app /app',
      ].join('\n'),
    )
    expect(res.unplaced).toEqual([])
    expect(res.text!.split('\n').slice(1, 3)).toEqual([
      `RUN --mount=type=cache,target=/root/.cache/go-build ${OTELC_INSTALL}`,
      `RUN --mount=type=cache,target=/root/.cache/go-build GOARCH=$TARGETARCH ${BIN} go build -ldflags "-X main.v=$(cat VERSION)" -o /app ./cmd/api`,
    ])
  })

  it('reads the Go version from an ARG default, an inherited stage, or else go.mod', () => {
    const argOld = dockerCase('ARG GO_VERSION=1.25\nFROM golang:${GO_VERSION}-alpine\nRUN go build -o /app .\n')
    expect(argOld.unplaced[0]?.reason).toBe('the build stage is Go 1.25; otelc v1.3.0 needs a Go 1.26 or later toolchain')
    const inherited = dockerCase('FROM golang:1.24 AS base\nFROM base AS build\nRUN go build -o /app .\n')
    expect(inherited.unplaced[0]?.reason).toBe('the build stage is Go 1.24; otelc v1.3.0 needs a Go 1.26 or later toolchain')
    const unknownImage = dockerCase('FROM debian:12\nRUN go build -o /app .\n', [1, 21])
    expect(unknownImage.unplaced[0]?.reason).toBe(
      "the build image doesn't name its Go toolchain and go.mod has no go or toolchain line at 1.26 or later; otelc v1.3.0 needs a Go 1.26 or later toolchain",
    )
    // Outside the golang images GOTOOLCHAIN=auto is Go's default, so go.mod at 1.26 switches to it.
    expect(dockerCase('FROM debian:12\nRUN go build -o /app .\n', [1, 26]).placed).toBe(1)
    for (const tag of ['golang', 'golang:latest', 'golang:alpine', 'golang:alpine3.17', 'golang:${GO}']) {
      expect(dockerCase(`FROM ${tag}\nRUN go build -o /app .\n`, [1, 27]).unplaced[0]?.reason).toBe(
        "the golang image tag doesn't pin a Go version; otelc v1.3.0 needs a Go 1.26 or later toolchain",
      )
    }
  })

  it('leaves OTEL_SERVICE_NAME alone when the Dockerfile already sets it', () => {
    const res = dockerCase('FROM golang:1.26\nENV OTEL_SERVICE_NAME=mine\nRUN go build -o /app .\n')
    expect(res.text).not.toContain('Added by neat')
    expect(res.placed).toBe(1)
  })
})

describe('Makefile and script builds', () => {
  it('rewrites a Makefile recipe with make variables, escaping $ for make (go-rest-api on Go 1.26)', async () => {
    const root = await copyFixture('go-rest-api')
    const file = path.join(root, 'Makefile')
    const before = await fs.readFile(file, 'utf8')
    const res = planGoStartFile(before, { file, kind: 'makefile', moduleGo: [1, 26] })
    expect(res.unplaced).toEqual([])
    const lines = res.text!.split('\n')
    const at = lines.findIndex((l) => l.includes('go install go.opentelemetry.io/otelc'))
    expect(lines[at - 1]).toBe('build:  ## build the API server binary')
    expect(lines[at]).toBe(`\t${otelcInstall('$$')}`)
    expect(lines[at + 1]).toBe('\tCGO_ENABLED=0 "$$(go env GOPATH | cut -d: -f1)/bin/otelc" go build ${LDFLAGS} -a -o server $(MODULE)/cmd/server')
    expect(restoreGoStartPath(res.text!)).toBe(before)
    expect(planGoStartFile(res.text!, { file, kind: 'makefile', moduleGo: [1, 26] }).text).toBeNull()
  })

  it('leaves the same Makefile unplaced on its real go 1.13 module', async () => {
    const root = await copyFixture('go-rest-api')
    const file = path.join(root, 'Makefile')
    const res = planGoStartFile(await fs.readFile(file, 'utf8'), { file, kind: 'makefile', moduleGo: [1, 13] })
    expect(res.text).toBeNull()
    expect(res.unplaced.map((u) => [u.line, u.reason])).toEqual([
      [50, "the machine that runs make doesn't name its Go toolchain and go.mod has no go or toolchain line at 1.26 or later; otelc v1.3.0 needs a Go 1.26 or later toolchain"],
    ])
  })

  it('keeps a recipe prefix, and lists variable go commands and make-variable builds', () => {
    const res = planGoStartFile(
      ['GOBUILD = go build -o bin/x', 'build:', '\t@go build -o bin/app ./cmd/app', 'other:', '\t$(GO) build ./...', ''].join('\n'),
      { file: '/m/Makefile', kind: 'makefile', moduleGo: [1, 26] },
    )
    expect(res.text!.split('\n').slice(2, 4)).toEqual([`\t@${otelcInstall('$$')}`, '\t@"$$(go env GOPATH | cut -d: -f1)/bin/otelc" go build -o bin/app ./cmd/app'])
    expect(res.unplaced.map((u) => [u.line, u.reason])).toEqual([
      [1, 'go build sits in a make variable, not a recipe'],
      [5, 'the go command comes from a variable'],
    ])
  })

  it('rewrites a shell script line, keeping its indentation', () => {
    const before = '#!/bin/sh\nset -e\nif [ -n "$X" ]; then\n  CGO_ENABLED=0 go build -o bin/app .\nfi\n'
    const res = planGoStartFile(before, { file: '/m/build.sh', kind: 'script', moduleGo: [1, 26] })
    expect(res.text!.split('\n').slice(3, 5)).toEqual([`  ${OTELC_INSTALL}`, `  CGO_ENABLED=0 ${BIN} go build -o bin/app .`])
    expect(restoreGoStartPath(res.text!)).toBe(before)
  })
})

describe('the module plan', () => {
  it('lists cmd/server/Dockerfile and the Makefile it runs (go-rest-api)', async () => {
    const root = await copyFixture('go-rest-api')
    const plan = await planGoStartPath(root, await fs.readFile(path.join(root, 'go.mod'), 'utf8'), [{ dir: root, service: 'go-rest-api' }])
    expect(plan.placed).toBe(0)
    // Its cmd/server/Dockerfile runs make on golang:alpine, which pins no Go version.
    expect(plan.unplaced.map((u) => [path.relative(root, u.file), u.line, u.reason.split(';')[0]])).toEqual([
      ['Makefile', 50, 'Dockerfile:24 runs make on a golang image tag that pins no Go version'],
    ])
  })

  it('names the binary a root Dockerfile builds in a multi-binary module (ADR-255)', async () => {
    for (const b of ['api', 'worker']) {
      await fs.mkdir(path.join(dir, 'cmd', b), { recursive: true })
      await fs.writeFile(path.join(dir, 'cmd', b, 'main.go'), 'package main\n\nimport "net/http"\n\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n')
    }
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM golang:1.26 AS build\nRUN go build -o /app ./cmd/worker\nFROM scratch\n')
    const services = [
      { dir: path.join(dir, 'cmd', 'api'), service: 'api' },
      { dir: path.join(dir, 'cmd', 'worker'), service: 'worker' },
    ]
    const plan = await planGoStartPath(dir, 'module example.com/m\n\ngo 1.26\n', services)
    expect(plan.files[0]?.text).toContain('ENV OTEL_SERVICE_NAME=worker')
  })

  it('names a Dockerfile that builds no Go binary', async () => {
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM gcr.io/distroless/static\nCOPY app /app\n')
    const plan = await planGoStartPath(dir, 'module example.com/m\n\ngo 1.26\n', [{ dir, service: 'm' }])
    expect(plan.unplaced[0]?.reason).toMatch(/builds no Go binary itself/)
  })
})

describe('the Go installer', () => {
  it('writes the start path instead of attaching, and a re-run changes nothing (lunar)', async () => {
    const root = await copyFixture('lunar')
    const goMod = await fs.readFile(path.join(root, 'go.mod'), 'utf8')
    const original = await fs.readFile(path.join(root, 'Dockerfile'), 'utf8')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.attach).toBeUndefined()
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.entrypointEdits).toHaveLength(4)
    expect(plan.warnings).toBeUndefined()

    const result = await goInstaller.apply(plan)
    expect(result.outcome).toBe('instrumented')
    expect(result.followUpInstall).toBeUndefined()
    expect(result.writtenFiles.map((f) => path.basename(f)).sort()).toEqual(['.env.neat', '.gitignore', 'Dockerfile'])
    const written = await fs.readFile(path.join(root, 'Dockerfile'), 'utf8')
    expect(written).toContain(`RUN CGO_ENABLED=0 GOOS=linux ${BIN} go build -a -ldflags='-w -s' -o lunar ./cmd`)
    expect(await fs.readFile(path.join(root, 'go.mod'), 'utf8')).toBe(goMod)
    expect(restoreGoStartPath(written)).toBe(original)

    expect(goStartPathReport(plan.entrypointEdits, result.writtenFiles)).toEqual([
      `neat: start path written to ${path.join(root, 'Dockerfile')} (build with otelc v1.3.0):`,
      `  + line 17: RUN ${OTELC_INSTALL}`,
      "  - line 17: RUN CGO_ENABLED=0 GOOS=linux go build -a -ldflags='-w -s' -o lunar ./cmd",
      `  + line 17: RUN CGO_ENABLED=0 GOOS=linux ${BIN} go build -a -ldflags='-w -s' -o lunar ./cmd`,
      '  + line 21: ENV OTEL_SERVICE_NAME=lunar',
      `neat: start path written to ${path.join(root, '.gitignore')} (build with otelc v1.3.0):`,
      '  + line 2: .otelc-build/',
    ])
    expect(await fs.readFile(path.join(root, '.gitignore'), 'utf8')).toBe('# otelc build scratch (added by neat, ADR-322)\n.otelc-build/\n')

    const replan = await goInstaller.plan(root, { project: 'proj' })
    expect(replan.attach).toBeUndefined()
    expect(replan.entrypointEdits).toEqual([])
    const reapply = await goInstaller.apply(replan)
    expect(reapply.outcome).toBe('already-instrumented')
    expect(await fs.readFile(path.join(root, 'Dockerfile'), 'utf8')).toBe(written)
  })

  it('never instruments a service otelc would not see: Fiber v3 and native pgx stay on eBPF attach (go-clean-template)', async () => {
    const root = await copyFixture('go-clean-template')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.attach).toBe('go-ebpf')
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.warnings).toEqual([
      "neat: Go start path unplaced: Dockerfile:18: otelc v1.3.0 doesn't instrument github.com/gofiber/fiber/v3, so this service's requests through it would go unseen",
    ])
  })

  it('lists the unpinned Dockerfile and the old-module Makefile (go-gin-example)', async () => {
    const root = await copyFixture('go-gin-example')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.attach).toBe('go-ebpf')
    expect(plan.warnings?.map((w) => w.split(';')[0])).toEqual([
      "neat: Go start path unplaced: Dockerfile:6: the golang image tag doesn't pin a Go version",
      "neat: Go start path unplaced: Makefile:6: the machine that runs make doesn't name its Go toolchain and go.mod has no go or toolchain line at 1.26 or later",
    ])
  })

  it('falls back to eBPF attach when no build can be placed, listing why (ecom)', async () => {
    const root = await copyFixture('ecom')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.attach).toBe('go-ebpf')
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.warnings?.map((w) => w.split(';')[0])).toEqual([
      'neat: Go start path unplaced: Dockerfile:12: the build stage is Go 1.22',
      "neat: Go start path unplaced: Makefile:2: the machine that runs make doesn't name its Go toolchain and go.mod has no go or toolchain line at 1.26 or later",
    ])
  })

  it('places a covered server that also uses an uncovered driver, warning what will not be seen', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), 'module example.com/shop\n\ngo 1.26\n\nrequire github.com/jackc/pgx/v5 v5.7.0\n')
    await fs.writeFile(
      path.join(dir, 'main.go'),
      'package main\n\nimport (\n\t"net/http"\n\n\t"github.com/jackc/pgx/v5/pgxpool"\n)\n\nvar _ *pgxpool.Pool\n\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n',
    )
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM golang:1.26 AS build\nRUN go build -o /app .\nFROM scratch\n')
    const plan = await goInstaller.plan(dir, { project: 'proj' })
    expect(plan.attach).toBeUndefined()
    expect(plan.entrypointEdits.length).toBeGreaterThan(0)
    expect(plan.warnings).toEqual([
      "neat: Go start path: otelc v1.3.0 doesn't instrument github.com/jackc/pgx/v5, so this service's calls through it won't be seen",
    ])
  })

  it('writes no start path under --source-edit', async () => {
    const root = await copyFixture('go-clean-template')
    const plan = await goInstaller.plan(root, { project: 'proj', sourceEdit: true })
    expect(plan.entrypointEdits.some((e) => path.basename(e.file) === 'Dockerfile')).toBe(false)
  })
})

describe('.otelc-build/ stays out of git', () => {
  it('appends under a NEAT comment, leaves an existing spelling alone, and restores byte for byte', () => {
    const block = '# otelc build scratch (added by neat, ADR-322)\n.otelc-build/\n'
    expect(withOtelcBuildIgnored(null)).toBe(block)
    expect(withOtelcBuildIgnored('bin/\n')).toBe(`bin/\n\n${block}`)
    expect(withOtelcBuildIgnored('bin/')).toBe(`bin/\n${block}`)
    expect(withOtelcBuildIgnored('bin/\n/.otelc-build\n')).toBeNull()
    for (const before of ['bin/\n', 'bin/', '']) {
      expect(restoreGoStartPath(withOtelcBuildIgnored(before)!)).toBe(before)
    }
  })

  it('is planned with the start path, once', async () => {
    const root = await copyFixture('lunar')
    await fs.writeFile(path.join(root, '.gitignore'), 'bin/\n')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.entrypointEdits.filter((e) => path.basename(e.file) === '.gitignore')).toEqual([
      { file: path.join(root, '.gitignore'), before: 'line 4: (new line)', after: 'line 4: .otelc-build/' },
    ])
    await goInstaller.apply(plan)
    expect(await fs.readFile(path.join(root, '.gitignore'), 'utf8')).toBe(
      'bin/\n\n# otelc build scratch (added by neat, ADR-322)\n.otelc-build/\n',
    )
    const replan = await goInstaller.plan(root, { project: 'proj' })
    expect(replan.entrypointEdits).toEqual([])
  })
})

describe('a list-valued GOPATH', () => {
  // A stand-in `go` that answers `go env GOPATH` and, for `go install`, writes an otelc
  // into $GOBIN that logs its arguments, so a real shell and make run the rewritten lines.
  const FAKE_GO = [
    '#!/bin/sh',
    'if [ "$1" = env ] && [ "$2" = GOPATH ]; then echo "$GOPATH"; exit 0; fi',
    'if [ "$1" = install ]; then',
    '  mkdir -p "$GOBIN"',
    '  echo "#!/bin/sh" > "$GOBIN/otelc"',
    '  echo "echo \\"otelc \\$*\\" >> \\"$LOG\\"" >> "$GOBIN/otelc"',
    '  chmod +x "$GOBIN/otelc"',
    '  exit 0',
    'fi',
    'exit 1',
    '',
  ].join('\n')

  const run = promisify(execFile)
  async function fakeEnv(): Promise<NodeJS.ProcessEnv> {
    const bin = path.join(dir, 'fakebin')
    await fs.mkdir(bin, { recursive: true })
    await fs.writeFile(path.join(bin, 'go'), FAKE_GO, { mode: 0o755 })
    return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, GOPATH: `${dir}/first:${dir}/second`, LOG: path.join(dir, 'log') }
  }

  it('installs into and runs otelc from the first entry, in a shell script', async () => {
    const res = planGoStartFile('#!/bin/sh\nCGO_ENABLED=0 go build -o app .\n', { file: '/m/build.sh', kind: 'script', moduleGo: [1, 26] })
    await fs.writeFile(path.join(dir, 'build.sh'), res.text!)
    await run('sh', [path.join(dir, 'build.sh')], { env: await fakeEnv(), cwd: dir })
    expect(await fs.readFile(path.join(dir, 'log'), 'utf8')).toBe('otelc go build -o app .\n')
    expect(await fs.stat(path.join(dir, 'first', 'bin', 'otelc')).then(() => true)).toBe(true)
  })

  it('does the same from a Makefile recipe, with $$ for make', async () => {
    const hasMake = await run('make', ['--version']).then(() => true, () => false)
    if (!hasMake) return
    const res = planGoStartFile('build:\n\t@go build -o app .\n', { file: '/m/Makefile', kind: 'makefile', moduleGo: [1, 26] })
    await fs.writeFile(path.join(dir, 'Makefile'), res.text!)
    await run('make', ['-s', 'build'], { env: await fakeEnv(), cwd: dir })
    expect(await fs.readFile(path.join(dir, 'log'), 'utf8')).toBe('otelc go build -o app .\n')
  })
})

describe('what otelc v1.3.0 covers', () => {
  const imports = (...pkgs: string[]) => pkgs
  const MOD = 'module example.com/m\n\ngo 1.26\n'

  it('covers net/http with database/sql (lunar) and a gin + gorm service with redigo as a warning (go-gin-example)', async () => {
    const { goModuleImports } = await import('../src/installers/go-otelc-coverage.js')
    const lunar = path.join(FIXTURES, 'lunar')
    expect(otelcCoverage(await goModuleImports(lunar), await fs.readFile(path.join(lunar, 'go.mod'), 'utf8'))).toEqual({ warnings: [] })
    const gin = path.join(FIXTURES, 'go-gin-example')
    expect(otelcCoverage(await goModuleImports(gin), await fs.readFile(path.join(gin, 'go.mod'), 'utf8'))).toEqual({
      warnings: ["otelc v1.3.0 doesn't instrument github.com/gomodule/redigo, so this service's calls through it won't be seen"],
    })
  })

  it("says a service that would report nothing, would report nothing", () => {
    expect(otelcCoverage(imports('github.com/valyala/fasthttp', 'github.com/jackc/pgx/v5/pgxpool'), MOD).unplaced).toBe(
      "otelc v1.3.0 doesn't instrument github.com/valyala/fasthttp, so this service would build instrumented but report nothing",
    )
    expect(otelcCoverage(imports('fmt', 'github.com/nats-io/nats.go'), MOD).unplaced).toBe(
      'otelc v1.3.0 instruments none of the libraries this module imports, so this service would build instrumented but report nothing',
    )
  })

  it('tells pgx through database/sql from native pgx, and Fiber v2 from v3', () => {
    expect(otelcCoverage(imports('net/http', 'github.com/jackc/pgx/v5/stdlib'), MOD)).toEqual({ warnings: [] })
    expect(otelcCoverage(imports('net/http', 'github.com/jackc/pgx/v5/pgxpool'), MOD).warnings).toEqual([
      "otelc v1.3.0 doesn't instrument github.com/jackc/pgx/v5, so this service's calls through it won't be seen",
    ])
    expect(otelcCoverage(imports('github.com/gofiber/fiber/v2', 'database/sql'), MOD)).toEqual({ warnings: [] })
    expect(otelcCoverage(imports('github.com/gofiber/fiber/v3'), MOD).unplaced).toMatch(/fiber\/v3, so this service would build instrumented/)
  })

  it("checks go.mod's version against a rule's minimum", () => {
    const old = 'module m\n\ngo 1.26\n\nrequire github.com/labstack/echo/v4 v4.1.17\n'
    expect(otelcCoverage(imports('github.com/labstack/echo/v4'), old).unplaced).toBe(
      "otelc v1.3.0 doesn't instrument github.com/labstack/echo/v4@v4.1.17 (its rule starts at v4.2.0), so this service would build instrumented but report nothing",
    )
    const ok = 'module m\n\ngo 1.26\n\nrequire (\n\tgithub.com/labstack/echo/v4 v4.13.3\n)\n'
    expect(otelcCoverage(imports('github.com/labstack/echo/v4'), ok)).toEqual({ warnings: [] })
  })

  it('links every covered package to the otelc rule that instruments it', async () => {
    const { OTELC_COVERAGE } = await import('../src/installers/go-otelc-coverage.js')
    expect(OTELC_COVERAGE.otelc).toBe(OTELC.version)
    for (const c of OTELC_COVERAGE.covered) {
      expect(c.rule).toMatch(/^https:\/\/github\.com\/open-telemetry\/opentelemetry-go-compile-contrib\/blob\/v0\.1\.0\/instrumentation\/.+\/otelc\.yaml$/)
    }
  })
})

describe('a Makefile or script that a golang image runs', () => {
  async function module(dockerfile: string, goMod: string): Promise<Awaited<ReturnType<typeof planGoStartPath>>> {
    await fs.writeFile(path.join(dir, 'go.mod'), goMod)
    await fs.writeFile(path.join(dir, 'main.go'), 'package main\n\nimport "net/http"\n\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n')
    await fs.writeFile(path.join(dir, 'Dockerfile'), dockerfile)
    await fs.writeFile(path.join(dir, 'Makefile'), 'build:\n\tgo build -o app .\n')
    await fs.mkdir(path.join(dir, 'scripts'), { recursive: true })
    await fs.writeFile(path.join(dir, 'scripts', 'build.sh'), '#!/bin/sh\ngo build -o app .\n')
    return planGoStartPath(dir, goMod, [{ dir, service: 'm' }])
  }
  // go.mod's toolchain line raises Go on a dev machine, but the golang images set GOTOOLCHAIN=local.
  const GO_MOD = 'module example.com/m\n\ngo 1.25\n\ntoolchain go1.26.0\n'

  it('stays unplaced when a pinned golang image below 1.26 runs it', async () => {
    const plan = await module('FROM golang:1.25 AS build\nCOPY . .\nRUN make build\nRUN ./scripts/build.sh\nFROM scratch\n', GO_MOD)
    expect(plan.placed).toBe(0)
    expect(plan.unplaced.map((u) => [path.relative(dir, u.file), u.reason])).toEqual([
      ['Makefile', 'Dockerfile:3 runs make on Go 1.25; otelc v1.3.0 needs a Go 1.26 or later toolchain'],
      ['scripts/build.sh', 'Dockerfile:4 runs it on Go 1.25; otelc v1.3.0 needs a Go 1.26 or later toolchain'],
    ])
  })

  it('stays unplaced when an unpinned golang image runs it', async () => {
    for (const from of ['FROM golang:alpine AS build', 'ARG GO\nFROM golang:${GO} AS build', 'FROM golang AS build']) {
      const plan = await module(`${from}\nRUN make build\nFROM scratch\n`, GO_MOD)
      // The image runs only make, so the script (built on the dev machine's toolchain) is still placed.
      expect(plan.files.map((f) => path.basename(f.file))).not.toContain('Makefile')
      expect(plan.unplaced.find((u) => path.basename(u.file) === 'Makefile')?.reason).toMatch(
        /^Dockerfile:\d runs make on a golang image tag that pins no Go version; otelc v1\.3\.0 needs a Go 1\.26 or later toolchain$/,
      )
    }
  })

  it('is placed when the image that runs it is golang 1.26', async () => {
    const plan = await module('FROM golang:1.26 AS build\nRUN make build\nFROM scratch\n', GO_MOD)
    expect(plan.files.map((f) => path.relative(dir, f.file)).sort()).toEqual(['.gitignore', 'Makefile', 'scripts/build.sh'])
  })
})
