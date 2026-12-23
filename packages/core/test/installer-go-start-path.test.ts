import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { goInstaller } from '../src/installers/go.js'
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
// copies of real repos (build files verbatim, go.mod cut to its module and go lines,
// main packages stubbed):
//   go-clean-template  evrone/go-clean-template @ 6ec2e3e  (multi-stage, cross-compiling RUN with a continuation)
//   ecom               sikozonpc/ecom @ 6cc2207             (golang:1.22.0 image, go 1.22 module)
//   go-gin-example     eddycjy/go-gin-example @ 4f5174c     (single-stage golang:latest, go 1.13 module)
//   go-rest-api        qiangxue/go-rest-api @ c310133       (Makefile build with make variables)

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

  it('rewrites a single-stage golang:latest build even when go.mod is old (go-gin-example)', async () => {
    const root = await copyFixture('go-gin-example')
    const file = path.join(root, 'Dockerfile')
    const before = await fs.readFile(file, 'utf8')
    const res = planGoStartFile(before, { file, kind: 'dockerfile', moduleGo: [1, 13], service: 'go-gin-example' })
    expect(res.unplaced).toEqual([])
    const lines = res.text!.split('\n')
    expect(lines.slice(0, 3)).toEqual([
      'FROM golang:latest',
      '# Added by neat (ADR-322): the name this service reports its spans under.',
      'ENV OTEL_SERVICE_NAME=go-gin-example',
    ])
    expect(lines).toContain(`RUN ${OTELC_INSTALL}`)
    expect(lines).toContain(`RUN ${BIN} go build .`)
    expect(restoreGoStartPath(res.text!)).toBe(before)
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
        reason: 'the build stage is Go 1.22; otelc v1.3.0 needs Go 1.26 or later',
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
    expect(argOld.unplaced[0]?.reason).toBe('the build stage is Go 1.25; otelc v1.3.0 needs Go 1.26 or later')
    const inherited = dockerCase('FROM golang:1.24 AS base\nFROM base AS build\nRUN go build -o /app .\n')
    expect(inherited.unplaced[0]?.reason).toBe('the build stage is Go 1.24; otelc v1.3.0 needs Go 1.26 or later')
    const unknownImage = dockerCase('FROM debian:12\nRUN go build -o /app .\n', [1, 21])
    expect(unknownImage.unplaced[0]?.reason).toBe(
      "the build image doesn't name its Go version and go.mod is on Go 1.21; otelc v1.3.0 needs Go 1.26 or later",
    )
    expect(dockerCase('FROM debian:12\nRUN go build -o /app .\n', [1, 26]).placed).toBe(1)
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
    expect(res.unplaced.map((u) => [u.line, u.reason])).toEqual([[50, 'go.mod is on Go 1.13; otelc v1.3.0 needs Go 1.26 or later']])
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
  it('keeps the Makefile unplaced when an old-Go Dockerfile runs make (so the image build never breaks)', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), 'module example.com/m\n\ngo 1.26\n')
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM golang:1.20-alpine AS build\nRUN make build\nFROM alpine\n')
    await fs.writeFile(path.join(dir, 'Makefile'), 'build:\n\tgo build -o app .\n')
    const plan = await planGoStartPath(dir, 'module example.com/m\n\ngo 1.26\n', [{ dir, service: 'm' }])
    expect(plan.placed).toBe(0)
    expect(plan.unplaced.map((u) => [path.basename(u.file), u.reason])).toEqual([
      ['Makefile', "Dockerfile:2 runs it on Go 1.20, below otelc's Go 1.26 floor"],
    ])
  })

  it('names the binary a root Dockerfile builds in a multi-binary module (ADR-255)', async () => {
    for (const b of ['api', 'worker']) {
      await fs.mkdir(path.join(dir, 'cmd', b), { recursive: true })
      await fs.writeFile(path.join(dir, 'cmd', b, 'main.go'), 'package main\n\nfunc main() {}\n')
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
  it('writes the start path instead of attaching, and a re-run changes nothing (go-clean-template)', async () => {
    const root = await copyFixture('go-clean-template')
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
    expect(written).toContain(`${BIN} go build -tags migrate`)
    expect(await fs.readFile(path.join(root, 'go.mod'), 'utf8')).toBe(goMod)
    expect(restoreGoStartPath(written)).toBe(original)

    expect(goStartPathReport(plan.entrypointEdits, result.writtenFiles)).toEqual([
      `neat: start path written to ${path.join(root, 'Dockerfile')} (build with otelc v1.3.0):`,
      `  + line 18: RUN ${OTELC_INSTALL}`,
      '  - line 19: go build -tags migrate -o /bin/app ./cmd/app',
      `  + line 19: ${BIN} go build -tags migrate -o /bin/app ./cmd/app`,
      '  + line 23: ENV OTEL_SERVICE_NAME=go-clean-template',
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

  it('places the Dockerfile and lists the old-module Makefile (go-gin-example)', async () => {
    const root = await copyFixture('go-gin-example')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.attach).toBeUndefined()
    expect(new Set(plan.entrypointEdits.map((e) => path.basename(e.file)))).toEqual(new Set(['Dockerfile', '.gitignore']))
    expect(plan.warnings).toEqual(['neat: Go start path unplaced: Makefile:6: go.mod is on Go 1.13; otelc v1.3.0 needs Go 1.26 or later'])
  })

  it('falls back to eBPF attach when no build can be placed, listing why (ecom)', async () => {
    const root = await copyFixture('ecom')
    const plan = await goInstaller.plan(root, { project: 'proj' })
    expect(plan.attach).toBe('go-ebpf')
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.warnings).toEqual([
      'neat: Go start path unplaced: Dockerfile:12: the build stage is Go 1.22; otelc v1.3.0 needs Go 1.26 or later',
      'neat: Go start path unplaced: Makefile:2: go.mod is on Go 1.22; otelc v1.3.0 needs Go 1.26 or later',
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
    const root = await copyFixture('go-clean-template')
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
