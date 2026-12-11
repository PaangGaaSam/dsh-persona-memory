#!/usr/bin/env node
/**
 * P0 拆分报告生成器。
 *
 * 为什么单独做成 tools 脚本而不是日更的一部分：P0 只验证「拆分规则准不准」，还在
 * 方案讨论阶段。把它接进日更会让人以为新存储已经上线；独立脚本可以随时重跑、
 * 对比规则改动前后的结果，而真实数据一个字节都不动。
 *
 * 只读：本脚本只读 $DSH_HOME/persona-memory 下的四个文件，产物写进工作区
 * p0-report/。运行前后会对四个源文件各算一次 SHA-256 与 mtime，写进
 * read-only-proof.txt；任何一格不等就以非零退出。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { deriveObjects, renderSplitReport } from '../lib/legacy/cognize.js'
import { resolveDshHome } from '../lib/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const OUT_DIR = path.join(REPO, 'p0-report')
const SOURCE_FILES = ['profile.md', 'lessons.md', 'facts.md', 'persona.md']

function splitChannels(text) {
  return String(text ?? '')
    .split(/[,，、\s]+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

function usage() {
  return [
    '用法：node tools/p0-split-report.mjs [--channels "对话,文件,命令,网络"]',
    '',
    '  --channels  本次探测到的接触外部通道，写入 self-model 的 form.snapshots；缺省为空数组（不伪造形态）。',
    '',
    `只读 $DSH_HOME/persona-memory 下的 ${SOURCE_FILES.join(' / ')}，产物写到 ${OUT_DIR}。`,
  ].join('\n')
}

function parseArgs(argv) {
  const options = { channels: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--channels') {
      options.channels = splitChannels(argv[i + 1] ?? '')
      i += 1
    } else if (arg.startsWith('--channels=')) {
      options.channels = splitChannels(arg.slice('--channels='.length))
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${usage()}\n`)
      process.exit(0)
    } else {
      process.stderr.write(`未知参数：${arg}\n\n${usage()}\n`)
      process.exit(2)
    }
  }
  return options
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex').toUpperCase()
}

/** 读一次文件：原始字节算哈希，解码后交给解析器；BOM 只在文本侧丢掉。 */
function readSource(dir, name) {
  const full = path.join(dir, name)
  const buffer = fs.readFileSync(full)
  const stat = fs.statSync(full)
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '')
  return {
    name,
    full,
    text,
    bytes: buffer.length,
    // 行数按人读的口径算：末尾换行不算多一行，空文件是 0 行。
    lines: text.length === 0 ? 0 : text.replace(/\n$/, '').split('\n').length,
    sha256: sha256(buffer),
    mtimeMs: stat.mtimeMs,
  }
}

function markdownProof(before, after, meta) {
  const rows = before.map((file, index) => {
    const next = after[index]
    const same = file.sha256 === next.sha256 && file.mtimeMs === next.mtimeMs
    return `| ${file.name} | ${file.bytes} | ${file.lines} | ${file.sha256} | ${next.sha256} | ${same ? '一致' : '**不一致**'} |`
  })
  const untouched = before.every((file, index) => file.sha256 === after[index].sha256 && file.mtimeMs === after[index].mtimeMs)
  return [
    '# P0 只读校验记录',
    '',
    `- 校验时间：${meta.generatedAt}`,
    `- 数据目录：${meta.sourceDir}`,
    `- 写入点：仅 p0-report/split-report.md、p0-report/read-only-proof.txt（都在工作区内）`,
    `- 结论：${untouched ? '四个源文件在本次运行前后 SHA-256 与 mtime 全部一致，未发生任何写入。' : '检测到源文件发生变化，本次结果不可信。'}`,
    '',
    '| 文件 | 字节 | 行数 | SHA-256（读之前） | SHA-256（写报告之后） | 前后一致 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const sourceDir = path.join(resolveDshHome(), 'persona-memory')

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    process.stderr.write(`数据目录不存在：${sourceDir}\n`)
    process.exit(1)
  }

  const missing = SOURCE_FILES.filter((name) => !fs.existsSync(path.join(sourceDir, name)))
  if (missing.length > 0) {
    process.stderr.write(`数据目录缺少文件：${missing.join('、')}（${sourceDir}）\n`)
    process.exit(1)
  }

  const before = SOURCE_FILES.map((name) => readSource(sourceDir, name))
  const sources = {
    profileText: before[0].text,
    lessonsText: before[1].text,
    factsText: before[2].text,
    personaText: before[3].text,
    channels: options.channels,
  }

  const result = deriveObjects(sources)
  const generatedAt = new Date().toISOString()
  const report = renderSplitReport(result, {
    generatedAt,
    sourceDir,
    channels: options.channels,
    files: before.map((file) => ({ name: file.name, bytes: file.bytes, lines: file.lines })),
  })

  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(path.join(OUT_DIR, 'split-report.md'), report, 'utf8')

  // 写完再读一次：如果读的时候用了写路径、或有别的进程改了文件，这里会暴露。
  const after = SOURCE_FILES.map((name) => readSource(sourceDir, name))
  const proof = markdownProof(before, after, { generatedAt, sourceDir })
  fs.writeFileSync(path.join(OUT_DIR, 'read-only-proof.txt'), proof, 'utf8')

  const unchanged = before.every((file, index) => file.sha256 === after[index].sha256 && file.mtimeMs === after[index].mtimeMs)
  const { total, byObject } = result.stats
  process.stdout.write([
    `source dir      : ${sourceDir}`,
    `entries         : ${total}`,
    `self            : ${byObject.self}`,
    `relation        : ${byObject.relation}`,
    `experience      : ${byObject.experience}`,
    `personality     : ${byObject.personality}`,
    `unclassified    : ${byObject.unclassified}`,
    `report          : ${path.join(OUT_DIR, 'split-report.md')}`,
    `read-only check : ${unchanged ? 'unchanged (4/4 files)' : 'CHANGED'}`,
  ].join('\n') + '\n')

  if (!unchanged) {
    process.stderr.write('源文件发生了变化：拒绝把这轮结果当作只读验证。\n')
    process.exit(1)
  }
}

main()
