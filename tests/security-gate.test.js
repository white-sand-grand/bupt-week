import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findSecretMatches, findStudentIds } from '../scripts/gate/security.mjs'

test('P0：密钥扫描覆盖 PKCS#8 私钥与标准 Cloudflare 令牌写法', () => {
  const names = (content) => findSecretMatches(content).map((hit) => hit.name)
  const begin = '-----BEGIN '
  const end = 'PRIVATE KEY-----'

  assert.ok(names(`${begin}${end}\nMIIB\n-----END PRIVATE KEY-----`).includes('私钥块'))
  assert.ok(names(`${begin}ENCRYPTED ${end}`).includes('私钥块'))
  assert.ok(names(`${begin}RSA ${end}`).includes('私钥块'))
  assert.equal(names('-----BEGIN PUBLIC KEY-----').length, 0)

  const token = 'a'.repeat(40)
  assert.ok(names(`CLOUDFLARE_API_TOKEN=${token}`).includes('Cloudflare API 令牌'))
  assert.ok(names(`const token = '${token}' // cloudflare`).includes('Cloudflare API 令牌'))
  assert.equal(names(`CLOUDFLARE_ACCOUNT_ID=${'b'.repeat(32)}`).length, 0)

  assert.ok(names(`ghp_${'x'.repeat(36)}`).includes('GitHub 令牌'))
})

test('P0：学号扫描不再锚定文件开头，并放行已知示例值', () => {
  assert.deepEqual(findStudentIds("const username = '2021987654'\n"), ['2021987654'])
  assert.deepEqual(findStudentIds('line1\nline2 2021987654 line3'), ['2021987654'])
  assert.deepEqual(findStudentIds("id='2021001234'"), [], '门禁/截图脚本里的已知示例值应放行')
  assert.deepEqual(findStudentIds('12021987654'), [], '更长数字串里的片段不算')
  assert.deepEqual(findStudentIds('20219876543'), [])
})
