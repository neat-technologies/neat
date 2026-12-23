/**
 * pyproject.toml dependency edits for the Python installer (ADR-322 step 1).
 *
 * Two dependency lists are written: PEP 621 `[project].dependencies` (pip,
 * uv, hatch, PDM, Poetry 2) and Poetry's `[tool.poetry.dependencies]` table.
 * A package lands in sorted position, before the first existing name that
 * sorts after it (an unsorted list keeps its order), in the list's own quote
 * style, indentation and trailing-comma habit. Lockfiles (`uv.lock`,
 * `poetry.lock`) are never touched (sdk-install.md, Lockfiles never touched).
 *
 * This is line editing, not a TOML round-trip: a layout it doesn't recognise
 * comes back as a reason, and the installer lists the manifest as unplaced.
 */

export interface PyDep {
  name: string
  version: string
}

export type PyprojectTarget = { kind: 'pep621' } | { kind: 'pep621-new' } | { kind: 'poetry' } | { reason: string }

// PEP 503 normalised name.
export function normaliseName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

// `fastapi[standard]>=0.1 ; python_version>"3"` → `fastapi`.
function requirementName(spec: string): string {
  const m = spec.trim().match(/^[A-Za-z0-9][A-Za-z0-9._-]*/)
  return m ? normaliseName(m[0]) : ''
}

interface Table {
  name: string
  header: number
  // First line after the table (the next header, or the end of the file).
  end: number
}

function tables(lines: readonly string[]): Table[] {
  const out: Table[] = []
  lines.forEach((line, i) => {
    const m = line.match(/^\s*\[\s*([^[\]]+?)\s*\]\s*(#.*)?$/)
    const arr = /^\s*\[\[/.test(line)
    if (m || arr) {
      if (out.length > 0) out[out.length - 1]!.end = i
      out.push({ name: m && !arr ? m[1]!.replace(/\s+/g, '').replace(/"/g, '') : '', header: i, end: lines.length })
    }
  })
  return out
}

interface ArrayElement {
  value: string
  line: number
  start: number
  end: number
}

interface TomlArray {
  open: { line: number; col: number }
  close: { line: number; col: number }
  elements: ArrayElement[]
}

// The `key = [ ... ]` array starting in [from, to), with its string elements.
function findArray(lines: readonly string[], key: string, from: number, to: number): TomlArray | null | 'not-strings' {
  for (let i = from; i < to; i++) {
    const m = lines[i]!.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[`))
    if (!m) continue
    const elements: ArrayElement[] = []
    let line = i
    let col = m[0].length
    for (; line < to; line++, col = 0) {
      const text = lines[line]!
      while (col < text.length) {
        const c = text[col]!
        if (c === '#') break
        if (c === ']') return { open: { line: i, col: m[0].length - 1 }, close: { line, col }, elements }
        if (c === '"' || c === "'") {
          let e = col + 1
          while (e < text.length && text[e] !== c) e += c === '"' && text[e] === '\\' ? 2 : 1
          if (e >= text.length) return 'not-strings'
          elements.push({ value: text.slice(col + 1, e), line, start: col, end: e + 1 })
          col = e + 1
          continue
        }
        if (c === ',' || c === ' ' || c === '\t') {
          col++
          continue
        }
        return 'not-strings'
      }
    }
    return 'not-strings'
  }
  return null
}

export function pyprojectTarget(raw: string): PyprojectTarget {
  const lines = raw.split('\n')
  const all = tables(lines)
  const project = all.find((t) => t.name === 'project')
  const poetry = all.find((t) => t.name === 'tool.poetry.dependencies')
  if (project) {
    const arr = findArray(lines, 'dependencies', project.header + 1, project.end)
    if (arr === 'not-strings') return { reason: '[project].dependencies is not a plain list of strings' }
    if (arr) return { kind: 'pep621' }
    const dyn = findArray(lines, 'dynamic', project.header + 1, project.end)
    const dynamicDeps = dyn !== null && dyn !== 'not-strings' && dyn.elements.some((e) => e.value === 'dependencies')
    if (poetry) return { kind: 'poetry' }
    if (dynamicDeps) return { reason: '[project].dependencies is dynamic (filled by the build backend)' }
    return { kind: 'pep621-new' }
  }
  if (poetry) return { kind: 'poetry' }
  return { reason: 'pyproject.toml declares no dependency list ([project].dependencies or [tool.poetry.dependencies])' }
}

// Normalised names already declared in the target list.
export function pyprojectNames(raw: string): Set<string> {
  const lines = raw.split('\n')
  const target = pyprojectTarget(raw)
  const all = tables(lines)
  const names = new Set<string>()
  if ('reason' in target) return names
  if (target.kind === 'poetry') {
    const t = all.find((x) => x.name === 'tool.poetry.dependencies')!
    for (let i = t.header + 1; i < t.end; i++) {
      const m = lines[i]!.match(/^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=/)
      if (m) names.add(normaliseName(m[1]!))
    }
    return names
  }
  const t = all.find((x) => x.name === 'project')!
  const arr = findArray(lines, 'dependencies', t.header + 1, t.end)
  if (arr && arr !== 'not-strings') for (const e of arr.elements) names.add(requirementName(e.value))
  return names
}

function addToArray(lines: string[], arr: TomlArray, dep: PyDep): string | null {
  const spec = `${dep.name}${dep.version}`
  const name = normaliseName(dep.name)
  const els = arr.elements
  const quote = els[0] ? lines[els[0].line]![els[0].start]! : '"'
  const lit = `${quote}${spec}${quote}`
  const before = els.find((e) => requirementName(e.value) > name)
  const oneLine = arr.open.line === arr.close.line
  if (oneLine) {
    const text = lines[arr.open.line]!
    if (els.length === 0) {
      lines[arr.open.line] = `${text.slice(0, arr.open.col + 1)}${lit}${text.slice(arr.close.col)}`
      return null
    }
    if (before) {
      lines[arr.open.line] = `${text.slice(0, before.start)}${lit}, ${text.slice(before.start)}`
    } else {
      const last = els[els.length - 1]!
      lines[arr.open.line] = `${text.slice(0, last.end)}, ${lit}${text.slice(last.end)}`
    }
    return null
  }
  // Multi-line: one element per line, none on the bracket lines.
  const elLines = els.map((e) => e.line)
  if (new Set(elLines).size !== els.length || elLines.some((l) => l === arr.open.line || l === arr.close.line)) {
    return 'the dependency list mixes one-line and multi-line entries'
  }
  const indentOf = (l: number) => lines[l]!.match(/^\s*/)![0]
  const indent = els[0] ? indentOf(els[0].line) : '    '
  const trailing = els.length > 0 && /^\s*,/.test(lines[els[els.length - 1]!.line]!.slice(els[els.length - 1]!.end))
  if (before) {
    lines.splice(before.line, 0, `${indentOf(before.line)}${lit},`)
    return null
  }
  if (els.length > 0) {
    const last = els[els.length - 1]!
    if (!trailing) {
      const t = lines[last.line]!
      lines[last.line] = `${t.slice(0, last.end)},${t.slice(last.end)}`
    }
    lines.splice(last.line + 1, 0, `${indent}${lit}${trailing ? ',' : ''}`)
    return null
  }
  lines.splice(arr.close.line, 0, `${indent}${lit},`)
  return null
}

// The file with every missing dependency added, or the reason it can't be.
export function addPyprojectDeps(raw: string, deps: readonly PyDep[]): { text: string } | { reason: string } {
  const target = pyprojectTarget(raw)
  if ('reason' in target) return target
  const lines = raw.split('\n')
  const cr = lines.length > 1 && lines.every((l, i) => i === lines.length - 1 || l.endsWith('\r'))
  const work = cr ? lines.map((l) => l.replace(/\r$/, '')) : lines
  const present = pyprojectNames(raw)
  const todo = [...deps]
    .filter((d) => !present.has(normaliseName(d.name)))
    .sort((a, b) => (normaliseName(a.name) < normaliseName(b.name) ? -1 : 1))
  for (const dep of todo) {
    const all = tables(work)
    if (target.kind === 'poetry') {
      const t = all.find((x) => x.name === 'tool.poetry.dependencies')!
      const name = normaliseName(dep.name)
      let at = -1
      let last = t.header
      for (let i = t.header + 1; i < t.end; i++) {
        const m = work[i]!.match(/^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=/)
        if (!m) continue
        last = i
        const key = normaliseName(m[1]!)
        if (key === 'python') continue
        if (at < 0 && key > name) at = i
      }
      if (at < 0) {
        // After the table's last key and whatever value lines follow it.
        at = t.end
        while (at > last + 1 && /^\s*(#.*)?$/.test(work[at - 1]!)) at--
      }
      // Poetry spells "any version" as `*`.
      work.splice(at, 0, `${dep.name} = "${dep.version || '*'}"`)
      continue
    }
    const t = all.find((x) => x.name === 'project')!
    const arr = findArray(work, 'dependencies', t.header + 1, t.end)
    if (arr === 'not-strings') return { reason: '[project].dependencies is not a plain list of strings' }
    if (arr === null) {
      // [project] with no dependencies key: add one after the table's last line.
      let at = t.end
      while (at > t.header + 1 && /^\s*(#.*)?$/.test(work[at - 1]!)) at--
      work.splice(at, 0, `dependencies = ["${dep.name}${dep.version}"]`)
      continue
    }
    const why = addToArray(work, arr, dep)
    if (why) return { reason: why }
  }
  const text = cr ? work.map((l, i) => (i === work.length - 1 ? l : `${l}\r`)).join('\n') : work.join('\n')
  return { text }
}
