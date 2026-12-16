#!/usr/bin/env node
// 部署哨兵：写入/校验会话与班级业务记录，验证升级/回滚不丢数据。
// 用法：node scripts/storage-sentinel.mjs write|verify <dataDir> <token...>
import { resolve } from 'node:path'
import { FileBusinessStore, FileSessionStore } from '../server/storage/file.js'

const [mode, dataDir, ...tokens] = process.argv.slice(2)
if (!['write', 'verify'].includes(mode) || !dataDir || tokens.length === 0) {
  console.error('用法：node scripts/storage-sentinel.mjs write|verify <dataDir> <token...>')
  process.exit(2)
}

const sessions = new FileSessionStore(resolve(dataDir, '.sessions.local'))
const business = new FileBusinessStore(resolve(dataDir, '.business.local'), sessions)
const fail = (message) => {
  console.error(message)
  process.exit(1)
}

for (const token of tokens) {
  const sessionKey = `deploy-sentinel:session:${token}`
  const classKey = `class:deploy-sentinel-${token}`
  if (mode === 'write') {
    const expiresAt = Date.now() + 7 * 86400000
    await sessions.set(sessionKey, { kind: 'deploy-sentinel', token, expiresAt })
    await business.transaction(async (store) => {
      await store.set(classKey, { id: classKey, name: 'deploy sentinel', token, expiresAt })
    })
  } else {
    const session = await sessions.get(sessionKey)
    if (!session || session.token !== token) fail(`会话哨兵缺失：${token}`)
    // 只读校验：服务运行时绝不从独立进程写业务快照（避免与在线事务并发覆盖/损坏）。
    const record = await business.transaction((store) => store.get(classKey), { readOnly: true })
    if (!record || record.token !== token) fail(`班级哨兵缺失：${token}`)
  }
}
