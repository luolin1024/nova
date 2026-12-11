// 运行：node --test src/lib/embedConsent.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { isLoopbackUrl, needsRemoteIndexAsk, remoteIndexAllowed, remoteIndexConsent, setRemoteIndexConsent } from './embedConsent.ts'

/** Node 里没有 localStorage：按测试需要装一个内存版 */
function fakeStorage() {
  const map = new Map<string, string>()
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  }
  ;(globalThis as { localStorage?: unknown }).localStorage = storage
  return map
}

test('loopback detection mirrors the Rust is_loopback', () => {
  for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:1234', 'http://127.8.8.8/v1', 'http://[::1]:8080/v1']) {
    assert.equal(isLoopbackUrl(url), true, url)
  }
  for (const url of ['https://api.deepseek.com/v1', 'http://localhost.example.com/v1', 'http://127.0.0.1.nip.io:8080/v1', '']) {
    assert.equal(isLoopbackUrl(url), false, url)
  }
})

test('ask only once for a remote embed endpoint, then remember the choice', () => {
  const store = fakeStorage()
  const remote = { base_url: 'https://api.deepseek.com/v1', embed_model: 'bge-m3' }

  assert.equal(needsRemoteIndexAsk(remote), true, '远端向量端点 + 没做过选择 → 要问')
  setRemoteIndexConsent('granted')
  assert.equal(remoteIndexConsent(), 'granted')
  assert.equal(needsRemoteIndexAsk(remote), false, '记住选择之后不再问')

  store.set('nova.embedRemoteConsent.v1', 'denied')
  assert.equal(needsRemoteIndexAsk(remote), false, '拒绝过也不再问')

  store.delete('nova.embedRemoteConsent.v1')
  assert.equal(needsRemoteIndexAsk(remote), true, '清掉选择后重新问')
})

test('loopback endpoints and local models never ask', () => {
  fakeStorage()
  assert.equal(needsRemoteIndexAsk({ base_url: 'http://localhost:11434/v1', embed_model: 'bge-m3' }), false, '本机端点直接放行')
  assert.equal(needsRemoteIndexAsk({ base_url: 'https://api.deepseek.com/v1', embed_model: '' }), false, '没配远端向量模型：走内置本地模型，不问')
  assert.equal(needsRemoteIndexAsk({ base_url: '', embed_model: 'bge-m3' }), false)
  assert.equal(needsRemoteIndexAsk({}), false)
})

test('remoteIndexAllowed gates the auto reindex path in store (S18)', () => {
  const store = fakeStorage()
  const remote = { base_url: 'https://api.deepseek.com/v1', embed_model: 'bge-m3' }

  assert.equal(remoteIndexAllowed(remote), false, '没做过选择：不自动建索引')
  setRemoteIndexConsent('denied')
  assert.equal(remoteIndexAllowed(remote), false, '拒绝过：永不自动建索引')
  setRemoteIndexConsent('granted')
  assert.equal(remoteIndexAllowed(remote), true, '同意过：自动建索引放行')

  assert.equal(remoteIndexAllowed({ base_url: 'http://localhost:11434/v1', embed_model: 'bge-m3' }), true, '本机端点永远放行')
  assert.equal(remoteIndexAllowed({ base_url: 'https://api.deepseek.com/v1', embed_model: '' }), true, '内置本地模型不走远端，放行')
  assert.equal(remoteIndexAllowed({}), true)
  store.delete('nova.embedRemoteConsent.v1')
})
