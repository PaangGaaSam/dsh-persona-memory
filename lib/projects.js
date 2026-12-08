import fs from 'node:fs'
import path from 'node:path'
import { createLogger } from './state.js'
import { readJson, resolveDshHome, writeJsonAtomic } from './util.js'

/**
 * 项目作用域：把「同一个项目在多个会话/工作区里各聊一遍」的结果归到一个名字下。
 *
 * 为什么单独一个文件、而不是把项目写进 config.json：配置是「我这台机器怎么跑」，
 * 项目表是「这些路径属于同一个项目」——前者是设置，后者是用户数据；混在一起，
 * 一次「恢复默认配置」就会把项目归属一起清掉。所以它是纯新增文件：
 * `$DSH_HOME/persona-memory/workspaces.json`，不改任何已有文件格式。
 *
 * 文件本身只记 key/title/paths 三件事：
 * - `key` 是进 `项目:<key>` 作用域的那一段，必须稳定、可手写；
 * - `title` 只给人看，不参与匹配；
 * - `paths` 是前缀：`D:\dsh-persona-memory` 同时覆盖主工作区和 `.worktrees\*`。
 */

export const PROJECTS_VERSION = 1

/** 作用域前缀。`项目:persona-memory` 里的 `项目` 必须和这里一致。 */
export const PROJECT_SCOPE_PREFIX = '项目'

/** 会话目录名形如 `--D-x-proj--`；拆掉首尾的 `--` 才是路径正文。 */
const SESSION_DIR_RE = /^--(.+)--$/

/** 自动兜底：没有 paths.projectsFile 的调用方（测试、纯渲染）不碰磁盘。 */
export const PROJECTS_FILENAME = 'workspaces.json'

/**
 * 路径归一化：只用于比较，不写回文件。
 *
 * Windows 路径大小写不敏感、斜杠方向混写，而 `D:\x\proj` 又必须不能命中
 * `D:\x\proj2`——所以统一成小写 + 反斜杠 + 去掉尾部分隔符，再按「路径段边界」
 * 前缀匹配。
 */
export function normalizeProjectPath(value) {
  return String(value ?? '')
    .trim()
    .normalize('NFKC')
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

/** 一条路径是否属于某个项目前缀（含自身）；按段边界，不做裸字符串前缀。 */
function coversPath(prefix, current) {
  if (prefix.length === 0) return false
  return current === prefix || current.startsWith(`${prefix}\\`)
}

/**
 * 当前 cwd 属于哪个项目。最长前缀优先：`D:\x\proj\.worktrees\ui` 同时被
 * `D:\x\proj` 和一个更具体的 `D:\x\proj\.worktrees\ui` 覆盖时，取后者。
 *
 * @param {{projects: Array<object>}|Array<object>} projects 项目表（或直接项目数组）
 * @param {string} cwd
 * @returns {object|undefined}
 */
export function projectForPath(projects, cwd) {
  const table = Array.isArray(projects) ? projects : projects?.projects
  const current = normalizeProjectPath(cwd)
  if (current.length === 0) return undefined
  let best
  let bestLength = -1
  for (const project of Array.isArray(table) ? table : []) {
    if (project === null || typeof project !== 'object') continue
    for (const raw of Array.isArray(project.paths) ? project.paths : []) {
      const prefix = normalizeProjectPath(raw)
      if (!coversPath(prefix, current)) continue
      // 严格大于：同样长的前缀属于两个项目时保持文件里的先后顺序。
      if (prefix.length > bestLength) {
        best = project
        bestLength = prefix.length
      }
    }
  }
  return best
}

/** 去掉不属于项目表的字段，读回和写盘共用同一个形状。 */
function normalizeProject(project) {
  if (project === null || typeof project !== 'object') return undefined
  const key = String(project.key ?? '').trim()
  if (key.length === 0) return undefined
  const paths = (Array.isArray(project.paths) ? project.paths : [])
    .map((value) => String(value ?? '').trim())
    .filter((value) => value.length > 0)
  if (paths.length === 0) return undefined
  const title = String(project.title ?? '').trim()
  return { key, title: title.length > 0 ? title : key, paths }
}

export function normalizeProjects(value) {
  const projects = []
  const seen = new Set()
  for (const raw of Array.isArray(value?.projects) ? value.projects : []) {
    const project = normalizeProject(raw)
    if (project === undefined) continue
    // 同一个 key 出现两次时只留第一条：作用域字符串只认 key，重复会让「这条
    // 事实属于谁」没有唯一答案。
    if (seen.has(project.key)) continue
    seen.add(project.key)
    projects.push(project)
  }
  return { version: PROJECTS_VERSION, projects }
}

/** 空项目表。首次读取时如果会话目录里什么都反解不出来，就落这一份。 */
export function emptyProjects() {
  return { version: PROJECTS_VERSION, projects: [] }
}

/**
 * 一个会话目录名反解成路径。
 *
 * DSH 的目录名把路径分隔符换成了 `-`，于是目录名里的连字符和分隔符长得一样
 * （`--D-dsh-persona-memory--` 既可能是 `D:\dsh\persona\memory`，也可能是
 * `D:\dsh-persona-memory`）。只按「横线转路径」直译，最后 10 个工区里 7 个会
 * 指到不存在的路径——项目于是永远匹配不上真实的 cwd，这层就白做了。
 *
 * 所以先枚举所有切分，取**文件系统里真实存在**的那个（段数最多者优先，最少
 * 改写名字）；一个都不存在时退化为直译，让「解析不出来就跳过」仍然有确定结果。
 *
 * @param {string} name 会话目录名
 * @param {{exists?: (file: string) => boolean}} [options] 测试可注入，避免依赖真盘
 * @returns {string} 解析出的路径；不是「--<盘符>-...--」形式时返回 ''
 */
export function decodeWorkspaceDir(name, options = {}) {
  const match = SESSION_DIR_RE.exec(String(name ?? '').trim())
  if (match === null) return ''
  const tokens = match[1].split('-').filter((token) => token.length > 0)
  if (tokens.length < 2) return ''
  const drive = tokens[0]
  // 只认盘符开头的绝对路径；`--nope--` 这类不是工区目录，跳过而不是猜。
  if (!/^[A-Za-z]$/.test(drive)) return ''
  const rest = tokens.slice(1)
  const exists = typeof options.exists === 'function' ? options.exists : (file) => fs.existsSync(file)
  const candidates = []
  const walk = (index, groups) => {
    if (index === rest.length) {
      candidates.push(groups.map((group) => group.join('-')).join('\\'))
      return
    }
    for (let end = index + 1; end <= rest.length; end += 1) {
      walk(end, [...groups, rest.slice(index, end)])
    }
  }
  walk(0, [])
  // 段数多 = 改写少：直译排在最前，只有直译不存在时才允许把相邻段用连字符合并。
  candidates.sort((a, b) => b.split('\\').length - a.split('\\').length)
  const prefix = `${drive.toUpperCase()}:`
  const full = (segments) => (segments.length === 0 ? `${prefix}\\` : `${prefix}\\${segments}`)
  for (const segments of candidates) {
    if (exists(full(segments))) return full(segments)
  }
  // 一个都不存在（工区被删掉了）：优先保留「最长的一段存在前缀」，剩下的按
  // 直译拼回去，这样至少还能看出它原来属于哪个目录。
  let best = candidates[0]
  let bestDepth = -1
  let bestPrefixLength = -1
  for (const segments of candidates) {
    const parts = segments.split('\\')
    let depth = 0
    let last = ''
    for (let count = 1; count <= parts.length; count += 1) {
      const candidate = full(parts.slice(0, count).join('\\'))
      if (!exists(candidate)) break
      depth = count
      last = candidate
    }
    if (depth > bestDepth || (depth === bestDepth && last.length > bestPrefixLength)) {
      best = segments
      bestDepth = depth
      bestPrefixLength = last.length
    }
  }
  return full(best)
}

/** key 取目录末段：`D:\dsh-persona-memory` → `dsh-persona-memory`。 */
function baseKeyOf(workspacePath) {
  const segments = String(workspacePath ?? '').split(/[\\/]+/).filter((segment) => segment.length > 0)
  const last = segments[segments.length - 1] ?? ''
  const cleaned = last
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : 'project'
}

function uniqueKey(base, used) {
  if (!used.has(base)) return base
  let index = 2
  while (used.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

/**
 * 扫会话目录名，反解出一张项目表。
 *
 * 一个路径一个项目（不是把同名目录自动归组）：自动归组需要语义判断，而错把
 * 两个项目并成一个，比让用户手改一行严重得多。
 */
export function generateProjects(sessionsRoot, options = {}) {
  const exists = typeof options.exists === 'function' ? options.exists : (file) => fs.existsSync(file)
  const table = emptyProjects()
  let names = []
  try {
    names = fs.readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return table
  }
  const used = new Set()
  const seenPaths = new Set()
  for (const name of names) {
    const workspacePath = decodeWorkspaceDir(name, { exists })
    if (workspacePath.length === 0) continue
    const normalized = normalizeProjectPath(workspacePath)
    if (seenPaths.has(normalized)) continue
    seenPaths.add(normalized)
    const key = uniqueKey(baseKeyOf(workspacePath), used)
    used.add(key)
    table.projects.push({ key, title: key, paths: [workspacePath] })
  }
  return table
}

/** 写盘：顺手归一化，读者永远只见到一种形状。 */
export function writeProjects(file, table) {
  const normalized = normalizeProjects(table)
  writeJsonAtomic(file, normalized)
  return normalized
}

/**
 * 读项目表；文件不存在时**自动生成一次**。
 *
 * 只在「文件不存在」时生成：`workspaces.json` 一旦落到盘上就是用户数据，之后
 * 手改的项目归属不能被下一次扫描覆盖。自动生成会写一行日志——一个悄悄出现
 * 的文件比一个不出现的文件更难解释。
 *
 * @returns {{table: object, generated: boolean, file: string, error: string}}
 */
export function readProjects(paths, options = {}) {
  const file = typeof paths === 'string' ? paths : paths?.projectsFile
  // 没有显式路径的调用方（测试、纯渲染）返回空表：它们不该为了渲染一段文字
  // 去扫真实的 sessions 目录，更不该往自己的临时目录里写一份项目表。
  if (typeof file !== 'string' || file.length === 0) {
    return { table: emptyProjects(), generated: false, file: '', error: '' }
  }
  const log = typeof options.log === 'function'
    ? options.log
    : (options.logDir ?? paths?.logDir) === undefined
      ? () => {}
      : (message) => createLogger(options.logDir ?? paths.logDir).info(message)
  if (fs.existsSync(file)) {
    const value = readJson(file, null)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      // 手改坏的文件不覆盖：项目归属是用户数据，静默重写等于丢掉他的编辑。
      const error = `${file} 不是合法的项目表 JSON，先按空表处理（未改写文件）`
      log(`projects: ${error}`)
      return { table: emptyProjects(), generated: false, file, error }
    }
    return { table: normalizeProjects(value), generated: false, file, error: '' }
  }
  const sessionsRoot = options.sessionsRoot ?? paths?.sessionsRoot ?? path.join(resolveDshHome(), 'sessions')
  const table = generateProjects(sessionsRoot, { exists: options.exists })
  writeProjects(file, table)
  log(`projects: generated ${file} from ${sessionsRoot} (${table.projects.length} projects)`)
  return { table, generated: true, file, error: '' }
}

/** 一段人能读的项目表文字：给日志、面板和 HTTP 的 `text` 字段共用。 */
export function renderProjects(projects) {
  const table = Array.isArray(projects) ? { projects } : projects
  const rows = normalizeProjects(table).projects
  if (rows.length === 0) return ''
  const lines = [`## 项目（${rows.length}）`]
  for (const project of rows) {
    const title = project.title === project.key ? '' : `（${project.title}）`
    lines.push(`- ${project.key}${title}`)
    for (const value of project.paths) lines.push(`  ${value}`)
  }
  return lines.join('\n')
}

/** 计数摘要：HTTP 与日志各取所需，避免各自数一遍。 */
export function summarizeProjects(projects) {
  const table = normalizeProjects(Array.isArray(projects) ? { projects } : projects)
  return {
    projects: table.projects.length,
    paths: table.projects.reduce((total, project) => total + project.paths.length, 0),
    keys: table.projects.map((project) => project.key),
  }
}
