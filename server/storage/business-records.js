import { isLive } from './is-live.js'

export const isLegacyBusinessKey = (key) => /^(?:class:|code:|user:.*:classes$)/.test(key)

/**
 * 事务内的记录视图。null 是迁移墓碑，删除后不能从旧存储复活。
 *
 * 视图带 dirty 标记：只有 set/delete、过期清理、legacy 迁移或墓碑写入才置位，
 * 文件事务据此决定是否重写快照（纯读 0 次写盘）。可注入 now 时钟便于测试。
 */
export function businessRecords(records, loadLegacy = async () => undefined, { now = () => Date.now(), readOnly = false } = {}) {
  const currentTime = () => now()
  const live = (value) => isLive(value, currentTime())
  let dirty = false

  if (!readOnly) {
    for (const [key, value] of records) {
      if (!isLegacyBusinessKey(key) && !live(value)) {
        records.delete(key)
        dirty = true
      }
    }
  }

  return {
    get dirty() {
      return dirty
    },
    async get(key) {
      if (!records.has(key) && !readOnly && isLegacyBusinessKey(key)) {
        const legacy = await loadLegacy(key)
        if (legacy) {
          records.set(key, legacy)
          dirty = true
        }
      }
      const value = records.get(key)
      if (live(value)) return structuredClone(value)
      if (value && !readOnly) {
        if (isLegacyBusinessKey(key)) {
          if (value !== null) {
            records.set(key, null)
            dirty = true
          }
        } else {
          records.delete(key)
          dirty = true
        }
      }
      return undefined
    },
    async set(key, value) {
      if (readOnly) throw new Error('只读事务不能写入')
      records.set(key, structuredClone(value))
      dirty = true
    },
    async delete(key) {
      if (readOnly) throw new Error('只读事务不能删除')
      if (isLegacyBusinessKey(key)) {
        if (records.get(key) !== null) {
          records.set(key, null)
          dirty = true
        }
      } else if (records.delete(key)) {
        dirty = true
      }
    },
  }
}
