#!/usr/bin/env node
/**
 * repair-v4 CLI：修复会话日志里孤立的 compaction/prune 与失效的 sourceEventSeqs 引用。
 * 用法：node bin/repair-v4.mjs [--dry-run] <session.jsonl | sessions-dir>
 */
import { repairTarget } from '../lib/repair-v4.js'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const target = args.find((arg) => !arg.startsWith('-'))
if (!target) {
  console.error('Usage: node bin/repair-v4.mjs [--dry-run] <session.jsonl | sessions-dir>')
  process.exit(2)
}
try {
  const results = await repairTarget(target, { dryRun })
  for (const result of results) console.log(JSON.stringify(result))
  if (results.some((result) => !result.ok)) process.exitCode = 1
} catch (error) {
  console.error(String(error?.message || error))
  process.exitCode = 1
}
