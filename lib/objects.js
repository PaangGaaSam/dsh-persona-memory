/**
 * 认知对象表：`person / agent / project / thing` 的稳定 id、显示名与别名。
 *
 * 为什么单独一张表：关系层要按对象挂信念，而「小龙虾」「花生」是同一个人。
 * 没有表，同一对象会按不同叫法各存一条关系，之后无论怎么归并都要猜「这两条是不是
 * 同一个人」。表只回答「是谁」，不回答「关系如何」，所以别名归并只改这一处。
 *
 * 存储位置约定也放在这里（`cognitionDir`）：其余几个新模块没有理由各自再拼一遍
 * 路径，拼错一次就会把数据写到别的目录。全部以 `dataDir` 为根，测试用 mkdtemp
 * 建临时目录，真实数据目录只在日更/面板里被读写。
 */
import path from 'node:path'
import { SELF_DEFAULTS } from './self-model.js'
import { ensureDir, readJson, readText, writeTextAtomic } from './util.js'

/** 四种对象类型。类型不是装饰：agent 多一个 trust 基线，person 的陈述默认可信。 */
export const OBJECT_TYPES = ['person', 'agent', 'project', 'thing']

/**
 * 内置的四个初始对象。
 *
 * 为什么预置而不是等第一次遇到：`person:用户` 是所有画像条目的默认归属，缺了它
 * 第一次双写就会失败；`thing:world` 是「不属于任何项目」的事实的落点，同样先有。
 * 它们仍然走 upsert，重复调用不会插第二份。
 */
export const DEFAULT_OBJECTS = [
  // 「D老师」是助手自己的身份（SELF_DEFAULTS.identity），不是用户的别名。
  { id: 'person:用户', type: 'person', name: '用户', aliases: [], primary: true },
  {
    id: 'agent:小龍虾',
    type: 'agent',
    name: '小龍虾',
    // 「小龙虾」「花生」历史上都指它；归并成同一个对象，关系才不会分叉。
    aliases: ['小龙虾', '花生'],
    primary: false,
  },
  { id: 'project:dsh-persona-memory', type: 'project', name: 'dsh-persona-memory', aliases: [], primary: false },
  { id: 'thing:world', type: 'thing', name: 'world', aliases: ['外部世界'], primary: false },
]

/** `<dataDir>/cognition`：所有认知对象层的文件都在这一个目录下。 */
export function cognitionDir(dataDir) {
  return path.join(dataDir, 'cognition')
}

export function objectsFile(dataDir) {
  return path.join(cognitionDir(dataDir), 'objects.json')
}

export function emptyObjects() {
  return { version: 1, objects: [] }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function aliasesOf(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const aliases = []
  for (const item of value) {
    const alias = textOf(item)
    if (alias.length === 0 || seen.has(alias)) continue
    seen.add(alias)
    aliases.push(alias)
  }
  return aliases
}

/**
 * 归一成写盘形状（字段顺序固定）。
 *
 * 固定顺序有两个用处：读写往返后字节可复现（幂等的验收就靠这个），以及手改过的
 * 文件在下一次写入时收敛成同一份排版，不会因为键顺序不同而「每晚都变一次」。
 */
function normalizeObject(value) {
  const type = OBJECT_TYPES.includes(value?.type) ? value.type : 'thing'
  return {
    id: textOf(value?.id),
    type,
    name: textOf(value?.name),
    aliases: aliasesOf(value?.aliases),
    primary: value?.primary === true,
    created_at: textOf(value?.created_at),
  }
}

export function readObjects(dataDir) {
  const raw = readJson(objectsFile(dataDir), null)
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.objects)) return emptyObjects()
  return {
    version: Number.isFinite(Number(raw.version)) ? Number(raw.version) : 1,
    objects: raw.objects.filter((item) => item !== null && typeof item === 'object').map(normalizeObject),
  }
}

/** 写盘形状。版本号固定 1，对象顺序即数组顺序。 */
export function objectsText(table) {
  return `${JSON.stringify({
    version: 1,
    objects: (table?.objects ?? []).map(normalizeObject),
  }, null, 2)}\n`
}

/**
 * 原子写，内容没变就不写。
 *
 * 日更每晚都会跑一遍双写；「没变化也重写」会让文件 mtime 天天变，幂等验收里
 * 「两遍字节不变」也会变成一句空话（字节可能一样，但落盘动作发生了）。
 */
export function writeObjects(dataDir, table) {
  const file = objectsFile(dataDir)
  const next = objectsText(table)
  if (readText(file, '') === next) return false
  ensureDir(path.dirname(file))
  writeTextAtomic(file, next)
  return true
}

export function objectsOf(table) {
  if (Array.isArray(table)) return table
  return Array.isArray(table?.objects) ? table.objects : []
}

function normalizeKey(value) {
  return textOf(value).toLowerCase()
}

export function objectById(table, id) {
  const key = textOf(id)
  if (key.length === 0) return null
  return objectsOf(table).find((object) => object.id === key) ?? null
}

/** 按显示名或别名找对象。 */
export function resolveByName(table, name) {
  const key = normalizeKey(name)
  if (key.length === 0) return null
  return objectsOf(table).find((object) => (
    normalizeKey(object.name) === key || object.aliases.some((alias) => normalizeKey(alias) === key)
  )) ?? null
}

/**
 * 插入或合并一个对象。
 *
 * 幂等按两条线判：id 相同，或现有对象的 name/aliases 已经能解析到这个新名字。
 * 命中时只做「补别名、补 primary」，绝不改名、不重排、不刷新 created_at——改名会
 * 让已经写进 relations 的 id 对不上，历史就断了。
 *
 * @param {{objects: object[]}} table 会被就地修改
 * @returns {object} 表里最终那条对象
 */
export function upsertObject(table, input, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  const type = OBJECT_TYPES.includes(input?.type) ? input.type : ''
  if (type === '') throw new Error(`未知的对象类型：${String(input?.type ?? '')}（只允许 ${OBJECT_TYPES.join(' / ')}）`)
  const name = textOf(input?.name)
  if (name.length === 0) throw new Error('对象缺少 name：没有名字就无法归并同一个对象')
  if (!Array.isArray(table.objects)) table.objects = []

  const id = textOf(input?.id) || `${type}:${name}`
  const existing = objectById(table, id) ?? resolveByName(table, name)
  if (existing !== null) {
    const aliases = aliasesOf([...existing.aliases, ...(Array.isArray(input?.aliases) ? input.aliases : []), name])
    // 自己的显示名不该同时也是别名，否则 resolveByName 会先撞到别名。
    existing.aliases = aliases.filter((alias) => normalizeKey(alias) !== normalizeKey(existing.name))
    if (input?.primary === true) existing.primary = true
    return existing
  }

  const created = normalizeObject({
    id,
    type,
    name,
    aliases: input?.aliases,
    primary: input?.primary,
    created_at: now.toISOString(),
  })
  created.aliases = created.aliases.filter((alias) => normalizeKey(alias) !== normalizeKey(created.name))
  table.objects.push(created)
  return created
}

/**
 * 保证内置对象都在表里，**只读不写**。
 *
 * 日更的 `cognitionStage` 用它拿到一张完整的表再一次性写盘；`GET /cognition`
 * 也用它，于是「一次日更都还没跑过」时面板看到的是四个初始对象，而不是一张空表。
 * 写不写盘由调用方决定——只读路由不该顺手创建文件。
 */
/**
 * 把"助手身份被当成用户别名"的存量错误从磁盘上清掉。
 *
 * ensureObjects 只在内存里合并默认对象，不写盘；所以存量文件要单独自愈一次。
 * 返回是否真的改过（调用方决定要不要写）。
 */
export function healObjectAliases(dataDir) {
  const table = readObjects(dataDir)
  let changed = 0
  for (const object of table.objects) {
    if (object.id !== 'person:用户') continue
    const next = (object.aliases ?? []).filter((alias) => alias !== SELF_DEFAULTS.identity)
    if (next.length !== (object.aliases ?? []).length) {
      object.aliases = next
      changed += 1
    }
  }
  if (changed > 0) writeObjects(dataDir, table)
  return { changed }
}

export function ensureObjects(dataDir, options = {}) {
  const table = readObjects(dataDir)
  // 存量表也要自愈：旧版把助手身份（SELF_DEFAULTS.identity）错设成"用户"的别名，
  // 只改 DEFAULT_OBJECTS 不会影响已落盘的文件。
  for (const object of table.objects) {
    if (object.id !== 'person:用户') continue
    const stale = new Set([SELF_DEFAULTS.identity])
    object.aliases = (object.aliases ?? []).filter((alias) => !stale.has(alias))
  }
  for (const object of DEFAULT_OBJECTS) upsertObject(table, object, options)
  return table
}
