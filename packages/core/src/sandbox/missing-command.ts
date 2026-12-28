import { promises as fs } from 'node:fs'
import path from 'node:path'

// The commands a failed test run says weren't found (sandbox-qa.md section 5, A missing command,
// neat#2483). A note beside the fail, never a verdict: output can't prove what caused a failure.
// Read inside the run: only a command's name ever leaves here.

const NAME = String.raw`[A-Za-z0-9][A-Za-z0-9._+-]{0,39}`
const LINE_CHARS = 4000
const NAMES_READ = 20
/** The most names a note gives. */
const NAMES_SAID = 3
const ANSI = new RegExp(String.raw`\u001b\[[0-9;?]*[A-Za-z]`, 'g')

// Node: `Error: spawnSync jq ENOENT`, or TAP's `error: 'spawn jq ENOENT'`.
const SPAWN = new RegExp(String.raw`(?:^|\s|')spawn(?:Sync)? (${NAME}) ENOENT'?$`)
// `/bin/sh: 1: jq: not found` (dash), `./x.sh: line 3: jq: command not found` (bash).
const SHELL = new RegExp(String.raw`(?:: (?:line )?\d+: |\b(?:ba|da)?sh: )(${NAME}): (?:command )?not found$`)
// Python says this of a file too, so a `subprocess` frame must be beside it.
const NO_FILE = new RegExp(String.raw`FileNotFoundError: \[Errno 2\] No such file or directory: '(${NAME})'$`)
const NEAR = 6

/** The commands the output says weren't found, in the order it says them. */
export function commandsNotFound(output: string): string[] {
  const lines = output.split('\n').map((l) => l.slice(0, LINE_CHARS).replace(ANSI, '').trimEnd())
  const found = new Set<string>()
  lines.forEach((line, i) => {
    const name = SPAWN.exec(line)?.[1] ?? SHELL.exec(line)?.[1]
    if (name) found.add(name)
    const file = NO_FILE.exec(line)?.[1]
    if (file && lines.slice(Math.max(0, i - NEAR), i + NEAR).some((l) => /\bsubprocess\.py\b/.test(l))) found.add(file)
  })
  return [...found].slice(0, NAMES_READ)
}

/**
 * What to say of the commands head's failed run didn't find, or null. `lacks` asks head's image which
 * of them it doesn't have, and `onBase` is what base's passing run said the same of.
 */
export async function missingCommandNote(o: {
  notFound: readonly string[]
  onBase: readonly string[]
  headDir: string
  baseDir: string
  /** Every package's directory on either side, both roots included, and the folders CI's job runs in. */
  packageDirs: readonly string[]
  lacks(names: string[]): Promise<ReadonlySet<string>>
}): Promise<string | null> {
  const names = o.notFound.filter((n) => !o.onBase.includes(n))
  if (names.length === 0) return null
  const installed = await workflowInstalls(o.baseDir)
  const asked: string[] = []
  for (const name of names) {
    if (!HOSTED_RUNNER_COMMANDS.has(name) && !installed.has(name)) continue
    if ((await exists(path.join(o.headDir, name))) || (await exists(path.join(o.baseDir, name)))) continue
    if (await declaredDependency(name, o.packageDirs)) continue
    if (await pythonDependency(name, o.packageDirs)) continue
    asked.push(name)
  }
  if (asked.length === 0) return null
  const lacking = await o.lacks(asked)
  const said = asked.filter((name) => lacking.has(name)).slice(0, NAMES_SAID).map((name) => `\`${name}\``)
  if (said.length === 0) return null
  const list = said.length === 1 ? said[0] : `${said.slice(0, -1).join(', ')} or ${said[said.length - 1]}`
  return `NEAT's sandbox has no ${list}, which may be why`
}

// The commands on GitHub's hosted Ubuntu 24.04 image that a slim image may lack (actions/runner-images,
// Ubuntu2404-Readme.md and its apt toolset). A name off it can still come from the repo's own workflow.
const HOSTED_RUNNER_COMMANDS: ReadonlySet<string> = new Set(
  `7z 7za 7zr acl getfacl setfacl ansible ansible-playbook ant aria2c autoconf automake autoreconf aws az azcopy bazel bazelisk bc
  bicep bison brotli buildah bunzip2 bzip2 cabal cargo chromedriver chromium clang clang++ clang-format clang-tidy cmake composer conda ctest
  curl dbus-daemon dig docker docker-compose dotnet fakeroot fastlane file firefox flex ftp g++ gcc gcloud geckodriver gem gfortran gh ghc
  gsutil git git-lfs go gofmt google-chrome gpg gpg2 gradle helm hg host ifconfig ip java javac jar jq julia kind kotlin kotlinc kubectl
  kustomize lz4 m4 make makeinfo mediainfo microsoft-edge minikube mvn mysql mysqladmin mysqldump nc netcat netstat newman nginx ninja
  node npm npx nslookup openssl packer parallel parcel lerna patchelf pg_dump pg_restore pgrep php phpunit pigz ping pip pip3 pipx pkg-config pkill
  podman ps psql pulumi pwsh python python3 ruby rpm rsync ruby rustc rustfmt rustup sam scp shellcheck skopeo sqlite3 ssh ssh-keygen
  sshpass stack sudo swift swig tar telnet time top tree unxz unzip upx wget xvfb-run Xvfb xz yamllint yarn yq zip zstd`.split(/\s+/),
)

// Packages whose command has another name.
const COMMANDS_OF: Readonly<Record<string, readonly string[]>> = {
  imagemagick: ['convert', 'identify', 'magick', 'mogrify'],
  graphicsmagick: ['gm'],
  ghostscript: ['gs'],
  'poppler-utils': ['pdftotext', 'pdftoppm', 'pdfinfo'],
  ripgrep: ['rg'],
  'fd-find': ['fdfind'],
  'tesseract-ocr': ['tesseract'],
  'redis-server': ['redis-server', 'redis-cli'],
  'redis-tools': ['redis-cli'],
  'postgresql-client': ['psql', 'pg_dump', 'pg_restore'],
  'libimage-exiftool-perl': ['exiftool'],
  libreoffice: ['libreoffice', 'soffice'],
}

const FILE_BYTES = 1_000_000
const WORKFLOWS_READ = 50

/** What a checkout's GitHub workflows install by name, and the commands of the packages listed above. */
async function workflowInstalls(dir: string): Promise<Set<string>> {
  const out = new Set<string>()
  const folder = path.join(dir, '.github', 'workflows')
  const files = (await fs.readdir(folder).catch(() => [])).filter((f) => /\.ya?ml$/.test(f)).sort()
  for (const file of files.slice(0, WORKFLOWS_READ)) {
    const text = (await readText(path.join(folder, file))).replace(/\\\r?\n/g, ' ')
    for (const line of text.split('\n')) {
      if (/^\s*#/.test(line)) continue
      const action = /^\s*(?:- )?uses: *['"]?[\w.-]+\/setup-([\w.-]+)@/.exec(line)?.[1]
      if (action) out.add(action)
      for (const m of line.slice(0, LINE_CHARS).matchAll(/\b(?:apt-get|apt|apk|brew|dnf|yum) (?:-\S+ )*(?:install|add) ([^;&|#]*)/g)) {
        for (const word of m[1]!.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, '').replace(/=.*$/, ''))) {
          if (word === '' || word.startsWith('-')) continue
          out.add(word)
          for (const command of COMMANDS_OF[word] ?? []) out.add(command)
        }
      }
    }
  }
  return out
}

async function declaredDependency(name: string, dirs: readonly string[]): Promise<boolean> {
  for (const dir of dirs) {
    let pkg: Record<string, unknown> | null = null
    try {
      pkg = JSON.parse(await readText(path.join(dir, 'package.json'))) as Record<string, unknown> | null
    } catch {
      continue
    }
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = pkg?.[key]
      if (deps && typeof deps === 'object' && Object.hasOwn(deps, name)) return true
    }
  }
  return false
}

// Python packages whose commands have another name.
const PYTHON_COMMANDS_OF: Readonly<Record<string, readonly string[]>> = {
  ansible: ['ansible', 'ansible-playbook'],
  'ansible-core': ['ansible', 'ansible-playbook'],
  awscli: ['aws'],
}

/** Whether any of the folders' Python manifests names the command's package, anywhere but in a comment. */
async function pythonDependency(name: string, dirs: readonly string[]): Promise<boolean> {
  for (const dir of new Set(dirs)) if (await inPythonManifests(name, dir)) return true
  return false
}

async function inPythonManifests(name: string, dir: string): Promise<boolean> {
  const top = await fs.readdir(dir).catch(() => [])
  const nested = await fs.readdir(path.join(dir, 'requirements')).catch(() => [])
  const files = [
    ...top.filter((f) => /^(?:pyproject\.toml|setup\.py|setup\.cfg|Pipfile|[\w.-]*requirements[\w.-]*\.(?:txt|in))$/.test(f)),
    ...nested.filter((f) => /\.(?:txt|in)$/.test(f)).map((f) => path.join('requirements', f)),
  ]
  const plain = (s: string): string => s.toLowerCase().replace(/[-_.]+/g, '-')
  const packages = new Set([plain(name), ...Object.keys(PYTHON_COMMANDS_OF).filter((p) => PYTHON_COMMANDS_OF[p]!.includes(name))])
  for (const file of files) {
    const text = (await readText(path.join(dir, file))).replace(/(^|\s)#.*$/gm, '')
    for (const m of text.matchAll(/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/g)) if (packages.has(plain(m[0]))) return true
  }
  return false
}

const exists = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false)

async function readText(file: string): Promise<string> {
  const st = await fs.lstat(file).catch(() => null)
  return st?.isFile() && st.size <= FILE_BYTES ? fs.readFile(file, 'utf8').catch(() => '') : ''
}
