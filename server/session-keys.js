/**
 * 会话键命名。主会话与派生凭证按同一 sessionId 关联，注销/过期必须一并清理。
 */
export function byrdocsSessionKey(sessionId) {
  return `byrdocs:${sessionId}`
}

export function derivedSessionKeys(sessionId, session) {
  return session?.kind === 'ucloud' ? [byrdocsSessionKey(sessionId)] : []
}
