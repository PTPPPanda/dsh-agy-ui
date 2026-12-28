import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractPresentedFiles, fileUrlToLocalPath } from '../lib/deliverables.mjs'
import { installModelRouter } from '../lib/router.mjs'

function makeAgent(provider = 'agy') {
  const log = []
  return {
    id: 'test-session',
    model: { current: () => ({ provider, model: 'gemini-4-neon-medium' }) },
    phase: { kind: 'running', turn: 0, abort: new AbortController() },
    inbox: { claim: () => [{ text: 'hi' }] },
    session: {
      id: 'test-session',
      cwd: process.cwd(),
      log,
      append(type, data, options) {
        const entry = { type, data, ...options, seq: log.length + 1 }
        log.push(entry)
        return entry
      },
    },
    turn: async () => 'native',
    dispatch: { emit() {} },
    ctx: { dispatch() {} },
  }
}

test('deliverables: 识别 file:///（含中文与空格）与反引号绝对路径并过滤不存在文件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh agy test '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const img = join(dir, '封面_横版_4x3.png')
  const report = join(dir, '报告.json')
  writeFileSync(img, Buffer.alloc(2048))
  writeFileSync(report, '{"ok":true}')

  const fileUrl = 'file:///' + img.replace(/\\/g, '/')
  assert.equal(fileUrlToLocalPath(fileUrl + '#L10-L20'), img)

  const extracted = extractPresentedFiles(
    `横版封面：[封面预览](${fileUrl})\n缺失：[无](file:///Z:/not-exist-12345.png)\n报告：\`${report}\``,
  )
  assert.equal(extracted.length, 2)
  assert.equal(extracted[0].path, img)
  assert.match(extracted[0].description, /封面预览/)
  assert.equal(extracted[1].path, report)
})

test('router: tool/result 使用 DSH 原生 role=tool 格式且回合结束自动发出 deliverables/presented', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh router test '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const img = join(dir, 'preview.png')
  writeFileSync(img, Buffer.alloc(1024))
  const fileUrl = 'file:///' + img.replace(/\\/g, '/')

  const item = makeAgent('agy')
  const router = installModelRouter({
    ctx: { agents: { list: () => [item] } },
    runtime: { config: {} },
    createDriver: () => {
      const driver = new EventEmitter()
      return Object.assign(driver, {
        start: async () => {},
        close: async () => {},
        send: async () => {
          driver.emit('tool', { toolCallId: 'call_demo_1', name: 'read_file', status: 'pending', args: '{}' })
          driver.emit('tool', { toolCallId: 'call_demo_1', name: 'read_file', status: 'completed', output: { output: 'ok' } })
          driver.emit('message', { role: 'assistant', content: `已生成：[封面预览](${fileUrl})` })
          driver.emit('done', {})
        },
      })
    },
  })

  await item.turn()

  const toolResult = item.session.log.find(e => e.type === 'tool/result')
  assert(toolResult, '应写入 tool/result 事件')
  assert.equal(toolResult.data.message.role, 'tool')
  assert.equal(toolResult.data.message.toolCallId, 'call_demo_1')
  assert.equal(toolResult.data.message.content[0].type, 'text')

  const presented = item.session.log.find(e => e.type === 'deliverables/presented')
  assert(presented, '应自动追加原生 deliverables/presented 事件')
  assert.equal(presented.data.files.length, 1)
  assert.equal(presented.data.files[0].path, img)

  await router.dispose()
})
