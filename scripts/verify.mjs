/**
 * 模型层回归检查（不需要浏览器，node scripts/verify.mjs）
 *
 * 1. 把 wv2-launcher/config.json 灌进模型再导出，逐字段比对是否无损；
 * 2. 在这份真实配置上跑校验引擎，打印发现的问题；
 * 3. 把 8 种 type 各新建一条，确认必填字段与类型专属字段都正确输出。
 */
import fs from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const sourcePath = path.resolve(root, '../wv2-launcher/config.json')

const result = await build({
  stdin: {
    contents: `export * from './src/schema.js'; export * from './src/model.js'; export * from './src/validate.js'; export * from './src/merge.js';`,
    resolveDir: root,
    loader: 'js'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent'
})
const code = result.outputFiles[0].text
const m = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))

/* ---------------------------------------------- 1. 真实配置往返无损 */
const source = JSON.parse(fs.readFileSync(sourcePath, 'utf-8'))
const st = m.stateFromJson(source)
const out = m.buildConfig(st)

try {
  assert.deepStrictEqual(out, source)
  console.log('✅ 往返无损：导入现有 config.json → 导出，逐字段完全一致')
} catch (e) {
  console.log('❌ 往返有差异，下面列出不一致的条目：')
  const a = out.items, b = source.items
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    try { assert.deepStrictEqual(a[i], b[i]) }
    catch (err) {
      console.log(`  items[${i}] id=${b[i]?.id}`)
      const keys = new Set([...Object.keys(a[i] || {}), ...Object.keys(b[i] || {})])
      for (const k of keys) {
        if (JSON.stringify(a[i]?.[k]) !== JSON.stringify(b[i]?.[k])) {
          console.log(`    ${k}: 导出=${JSON.stringify(a[i]?.[k])} 原始=${JSON.stringify(b[i]?.[k])}`)
        }
      }
    }
  }
  for (const key of ['name', 'version', 'groups', 'schedules', 'callback']) {
    try { assert.deepStrictEqual(out[key], source[key]) }
    catch (err) { console.log(`  顶层 ${key} 不一致`) }
  }
  process.exitCode = 1
}

/* ---------------------------------------------- 2. 校验引擎 */
const found = m.validateAll(st)
const errors = found.filter(x => x.level === 'error')
const warns = found.filter(x => x.level === 'warn')
console.log(`\n📋 现有配置校验：${errors.length} 错误 / ${warns.length} 提醒`)
for (const e of [...errors, ...warns].slice(0, 20)) {
  console.log(`  [${e.level}] ${e.where} · ${e.field}: ${e.msg}`)
}
if (errors.length) process.exitCode = 1

/* ---------------------------------------------- 3. 8 种 type 新建 */
console.log('\n🧩 新建条目检查：')
for (const t of m.ITEM_TYPES) {
  const it = m.createItem(t.value)
  it.id = 'demo-' + t.value
  it.name = '演示 ' + t.value
  it.target = t.targetHint
  it._include.subtitle = true
  it.subtitle = '来自生成器'
  const obj = m.serializeItem(it)
  const keys = Object.keys(obj)
  const ok = ['id', 'name', 'type', 'target'].every(k => k in obj) && obj.type === t.value
  console.log(`  ${ok ? '✅' : '❌'} ${t.value.padEnd(9)} → ${keys.join(', ')}`)
  if (!ok) process.exitCode = 1
}

/* ---------------------------------------------- 4. 模板体检 */
const tpl = m.createItem('webhook')
tpl.target = 'https://example.com/{{who}}'
tpl._include.params = true
tpl.params = [m.stateFromJson({ items: [{ params: [{ name: 'who', label: '谁' }] }] }).items[0].params[0]]
console.log('\n🔤 模板体检：')
console.log('   已声明 who    → 变量', m.itemTemplateVars(tpl), '(应被识别，且不报未声明错误)')
tpl.params = []
console.log('   未声明 params → 变量', m.itemTemplateVars(tpl), '(应在校验里给出 warn)')

/* ---------------------------------------------- 5. 合并导入 */
console.log('\n🔀 合并导入检查：')
let mPass = 0
let mFail = 0
const chk = (name, cond, extra) => {
  if (cond) { mPass += 1; console.log('  ✅ ' + name) }
  else { mFail += 1; console.log('  ❌ ' + name + (extra ? ' | ' + extra : '')); process.exitCode = 1 }
}

const baseJson = {
  name: 'BASE', version: 1, customTop: 'keep-me',
  items: [
    { id: 'a', name: 'A', type: 'app', target: 'app.exe', params: [{ name: 'who', label: '谁' }], legacy: 1 },
    { id: 'b', name: 'B', type: 'url', target: 'https://b.example', enabled: false }
  ],
  groups: [{ id: 'g1', name: 'G1' }],
  schedules: [{ id: 's1', run: 'a', at: '09:00', enabled: false }]
}
const incJson = {
  name: 'INCOMING', version: 99,
  items: [
    { id: 'b', name: 'B-NEW', type: 'cmd', target: 'ipconfig /all', fresh: true },
    { id: 'c', name: 'C', type: 'folder', target: '.' },
    { id: 'c', name: 'C2', type: 'folder', target: 'D:/' }        // 导入文件内部自身重复
  ],
  groups: [{ id: 'g2', name: 'G2' }, { id: 'g1', name: 'G1-NEW' }],
  schedules: [
    { id: 's1', run: 'c', at: '10:00' },
    { run: 'a', every: '1h' }                                     // 无 id（可选字段）
  ]
}
const base = m.stateFromJson(baseJson)
const inc = m.stateFromJson(incJson)
const baseFrozen = JSON.stringify(base)
const incFrozen = JSON.stringify(inc)

const previewKeep = m.analyzeMerge(base, inc, 'keep')
const previewReplace = m.analyzeMerge(base, inc, 'replace')
const { state: kState, stats: kStats } = m.mergeStates(base, inc, 'keep')
const { state: rState, stats: rStats } = m.mergeStates(base, inc, 'replace')

chk('纯函数：不修改 current / incoming', JSON.stringify(base) === baseFrozen && JSON.stringify(inc) === incFrozen)
chk('预览统计 == 执行统计（keep）', JSON.stringify(previewKeep.totals) === JSON.stringify(kStats.totals))
chk('预览统计 == 执行统计（replace）', JSON.stringify(previewReplace.totals) === JSON.stringify(rStats.totals))
chk('冲突清单去重且带分类', previewKeep.conflictIds.length === 4 && previewKeep.conflictIds.every(c => c.label && c.id),
  JSON.stringify(previewKeep.conflictIds))
chk('导入文件内部重复 ID 被识别', previewKeep.duplicates.some(d => d.kind === 'items' && d.id === 'c' && d.count === 2))

chk('keep：新 ID 追加、重复跳过', kState.items.map(x => x.id).join(',') === 'a,b,c', kState.items.map(x => x.id).join(','))
chk('keep：重复条目保持原有整条', kState.items[1].name === 'B' && kState.items[1].type === 'url' && kState.items[1].target === 'https://b.example')
chk('keep：分组 / 任务同样按 id 判重', kState.groups.length === 2 && kState.groups[0].name === 'G1' && kState.schedules.length === 2 && kState.schedules[0].at === '09:00')
chk('keep：顶层字段保持现有值', kState.meta.name === 'BASE' && kState.meta.version === 1 && kState.meta._extra.customTop === 'keep-me')

chk('replace：重复条目整条替换', rState.items[1].name === 'B-NEW' && rState.items[1].type === 'cmd' && rState.items[1]._extra.fresh === true)
chk('replace：保留原位置与原 _key', rState.items[1]._key === base.items[1]._key)
chk('replace：后出现的重复 ID 胜出', rState.items[2].name === 'C2' && rState.items[2].target === 'D:/')
chk('replace：未冲突条目的 params / 自定义键不受影响',
  rState.items[0].params?.[0]?.label === '谁' && rState.items[0]._extra.legacy === 1)
chk('replace：整条替换后可选字段开关跟着新配置',
  m.buildConfig(rState).items[1].enabled === undefined && m.buildConfig(rState).items[1].type === 'cmd')
chk('replace：定时任务与分组按新配置覆盖', rState.schedules[0].at === '10:00' && rState.groups[0].name === 'G1-NEW')
chk('schedules 无 id 一律追加', rState.schedules.length === 2 && !rState.schedules[1].id && rStats.totals.noId === 1)
chk('顶层 name / version / 自定义键不被导入文件改写',
  m.buildConfig(rState).name === 'BASE' && m.buildConfig(rState).version === 1 && m.buildConfig(rState).customTop === 'keep-me')
chk('合并不会产生 id 重复类校验错误',
  m.validateAll(rState).filter(x => x.level === 'error' && /重复/.test(x.msg)).length === 0)

let roundOk = true
let roundErr = ''
try { assert.deepStrictEqual(m.buildConfig(m.stateFromJson(m.buildConfig(rState))), m.buildConfig(rState)) }
catch (e) { roundOk = false; roundErr = e.message.slice(0, 140) }
chk('合并结果再导出仍逐字段无损', roundOk, roundErr)

const curNoGroups = m.stateFromJson({ name: 'X', items: [] })
const incWithGroups = m.stateFromJson({ groups: [{ id: 'g9' }] })
chk('导入带来新分组时自动打开 groups 键', m.mergeStates(curNoGroups, incWithGroups, 'keep').state.includeGroups === true)
const curOff = m.stateFromJson({ items: [], groups: [{ id: 'g1' }] })
curOff.includeGroups = false
chk('只覆盖已有分组时不擅自打开 groups 开关',
  m.mergeStates(curOff, m.stateFromJson({ groups: [{ id: 'g1', name: 'new' }] }), 'replace').state.includeGroups === false)
chk('导入带来新任务时自动打开 schedules 键',
  m.mergeStates(m.stateFromJson({ items: [] }), m.stateFromJson({ schedules: [{ id: 's9', run: 'a', at: '08:00' }] }), 'keep').state.includeSchedules === true)

const incNoId = m.stateFromJson({ items: [{ type: 'app', target: 'x' }], groups: [{ name: '无名' }] })
const pNoId = m.analyzeMerge(base, incNoId, 'keep')
chk('items / groups 无 ID 也一律追加',
  pNoId.totals.noId === 2 && m.mergeStates(base, incNoId, 'keep').state.items.length === base.items.length + 1)
console.log(`  → 合并用例 ${mPass} 通过 / ${mFail} 失败`)

/* ---------------------------------------------- 6. multipart / 动态值跟进 */
console.log('\n📎 multipart 与动态值检查：')
let qPass = 0
let qFail = 0
const ck = (name, cond, extra) => {
  if (cond) { qPass += 1; console.log('  ✅ ' + name) }
  else { qFail += 1; console.log('  ❌ ' + name + (extra ? ' | ' + extra : '')); process.exitCode = 1 }
}

ck('ITEM_FIELDS 含 multipart，且只对 webhook 生效',
  !!m.ITEM_FIELD_MAP.multipart && m.ITEM_FIELD_MAP.multipart.applies.join(',') === 'webhook')
ck('TEMPLATE_FIELDS 已补 multipart', m.TEMPLATE_FIELDS.includes('multipart'))
ck('TEMPLATE_RULES 生效字段列了 multipart', m.TEMPLATE_RULES.some(r => r.includes('/ multipart')))
ck('DYNAMIC_VALUES 补齐 4 个 file 系列',
  ['{{#file:路径}}', '{{#file-raw:路径}}', '{{#filebase64:路径}}', '{{#filehash:sha256:路径}}']
    .every(t => m.DYNAMIC_VALUES.some(d => d.tpl === t)))
ck('DYNAMIC_RULES 口径改为 headers + body',
  m.DYNAMIC_RULES.some(r => r.includes('headers 与 body 都展开')) &&
  !m.DYNAMIC_RULES.some(r => r.includes('只展开请求头')))
ck('新建 webhook 条目默认不写 multipart', !('multipart' in m.serializeItem(m.createItem('webhook'))))

const skeleton = m.createItem('webhook')
m.ensureUsable(skeleton, m.ITEM_FIELD_MAP.multipart)
ck('打开开关给出「完整式 + 一条待填文件行」骨架',
  skeleton.multipart && Array.isArray(skeleton.multipart.files) &&
  skeleton.multipart.files.length === 1 && skeleton.multipart.files[0].field === 'file' &&
  skeleton.multipart.fields && typeof skeleton.multipart.fields === 'object')

const mpCases = [
  ['完整式', { fields: { note: 'hi', tag: 'nightly' }, files: [{ field: 'photo', path: 'C:\\a.png', filename: 'a.png', type: 'image/png' }] }],
  ['单文件简写', { field: 'file', path: 'C:\\a.png' }],
  ['文件数组简写', [{ field: 'a', path: '1.png' }, { field: 'b', path: '2.png' }]],
  ['path 的 file 别名 + 自定义键', { field: 'f', file: 'C:\\a.png', customKey: 42 }]
]
for (const [label, mp] of mpCases) {
  const j = { items: [{ id: 'up', name: '上传', type: 'webhook', target: 'https://api.example.com/upload', multipart: mp }] }
  let ok = true, err = ''
  try { assert.deepStrictEqual(m.buildConfig(m.stateFromJson(j)), j) }
  catch (e) { ok = false; err = e.message.slice(0, 160) }
  ck(label + '：导入→导出逐字段无损', ok, err)
  const errs = m.validateAll(m.stateFromJson(j)).filter(x => x.level === 'error')
  ck(label + '：校验 0 错误', errs.length === 0, errs.map(x => x.msg).join(' / '))
}

const badStates = [
  ['没有任何可用文件', { files: [{ field: 'a' }] }, /没有可用的文件/],
  ['files 某项缺 path', { fields: { note: 'x' }, files: [{ field: 'a', path: '' }] }, /缺 path/],
  ['空对象', {}, /没有可用的文件/],
  ['值不是对象', 'oops', /必须是对象/]
]
for (const [label, mp, re] of badStates) {
  const st = m.stateFromJson({ items: [{ id: 'up', name: '上传', type: 'webhook', target: 'https://x', multipart: mp }] })
  const errs = m.validateAll(st).filter(x => x.level === 'error')
  ck('校验拦截：' + label, errs.some(x => x.field?.startsWith('multipart') && re.test(x.msg)), JSON.stringify(errs.map(x => x.msg)))
}

const both = m.stateFromJson({ items: [{
  id: 'up', name: '上传', type: 'webhook', target: 'https://x',
  body: '{"a":1}', multipart: { field: 'f', path: 'C:\\a.png' }
}] })
ck('body 与 multipart 共存给出提醒而非报错',
  m.validateAll(both).some(x => x.level === 'warn' && x.field === 'multipart' && /body 会被忽略/.test(x.msg)))

const tplMp = m.stateFromJson({ items: [{
  id: 'up', name: '上传', type: 'webhook', target: 'https://x',
  multipart: { fields: { note: '来自 {{who}}' }, files: [{ field: 'f', path: '{{file}}' }] }
}] }).items[0]
ck('multipart 里的 {{参数}} 被模板体检扫到', m.itemTemplateVars(tplMp).sort().join(',') === 'file,who', JSON.stringify(m.itemTemplateVars(tplMp)))
ck('未声明 params 时 multipart 的变量只警告不拦',
  m.validateAll(m.stateFromJson({ items: [{ id: 'up', name: '上传', type: 'webhook', target: 'https://x', multipart: { fields: { n: '{{who}}' }, files: [] } }] }))
    .some(x => x.level === 'warn' && x.field === 'params'))

const dynIt = m.stateFromJson({ items: [{
  id: 'up', name: '上传', type: 'webhook', target: 'https://x',
  headers: { 'X-Auth': '{{#file:C:\\token.txt}}' }, body: '{{#filebase64:C:\\a.png}}'
}] }).items[0]
ck('{{#…}} 动态值不被误判成参数变量', m.itemTemplateVars(dynIt).length === 0, JSON.stringify(m.itemTemplateVars(dynIt)))
console.log(`  → multipart / 动态值用例 ${qPass} 通过 / ${qFail} 失败`)

/* ---------------------------------------------- 7. 顶层 callback 跟进（上游 d48be68） */
console.log('\n↺ 顶层 callback 检查：')
let bPass = 0
let bFail = 0
const bc = (name, cond, extra) => {
  if (cond) { bPass += 1; console.log('  ✅ ' + name) }
  else { bFail += 1; console.log('  ❌ ' + name + (extra ? ' | ' + extra : '')); process.exitCode = 1 }
}
const same = (a, b) => { try { assert.deepStrictEqual(a, b); return true } catch (e) { return false } }
const cbIssues = st => m.validateAll(st).filter(x => x.where === '顶层 · callback')

/* 7.1 字段字典与默认值口径 */
bc('CALLBACK_FIELDS 为上游的 6 个字段',
  m.CALLBACK_FIELDS.map(f => f.key).join(',') === 'enabled,max,maxDepth,allow,onQuiet,popup',
  m.CALLBACK_FIELDS.map(f => f.key).join(','))
bc('6 个字段全部是可选，且默认值与 cbCfg() 一致',
  m.CALLBACK_FIELDS.every(f => f.required === false) &&
  m.CALLBACK_FIELD_MAP.enabled.default === true &&
  m.CALLBACK_FIELD_MAP.max.default === 5 &&
  m.CALLBACK_FIELD_MAP.maxDepth.default === 5 &&
  same(m.CALLBACK_FIELD_MAP.allow.default, []) &&
  m.CALLBACK_FIELD_MAP.onQuiet.default === 'notify' &&
  m.CALLBACK_FIELD_MAP.popup.default === 'native')
bc('onQuiet 枚举只有 notify / popup',
  m.CALLBACK_FIELD_MAP.onQuiet.options.map(o => o.value).join(',') === 'notify,popup')
bc('速查新增 callback 行为约定与 README 条目',
  m.CALLBACK_RULES.length >= 8 && m.README_NOTES.some(n => n.title.includes('callback')))

/* 7.2 缺省不写：老配置的导出顺序一个字不变 */
const plain = { name: 'X', version: 1, items: [], groups: [], schedules: [] }
const plainOut = m.buildConfig(m.stateFromJson(plain))
bc('没有 callback 时导出不含这个键',
  !Object.prototype.hasOwnProperty.call(plainOut, 'callback'), JSON.stringify(Object.keys(plainOut)))
bc('没有 callback 时顶层键顺序与旧版完全一致',
  Object.keys(plainOut).join(',') === 'name,version,items,groups,schedules', Object.keys(plainOut).join(','))
bc('emptyState() 默认 includeCallback=false', m.emptyState().includeCallback === false)

/* 7.3 结构化导入 / 导出 */
const cbFull = {
  enabled: false, max: 3, maxDepth: 9, allow: ['a'], onQuiet: 'popup',
  futureKey: { nested: 1 }          // 字典外子键也要原样留住
}
const jCb = { name: 'X', version: 1, items: [], callback: cbFull }
const stCb = m.stateFromJson(jCb)
const outCb = m.buildConfig(stCb)
bc('callback 是对象时结构化导入（includeCallback=true）', stCb.includeCallback === true)
bc('callback 逐字段导入→导出无损（含字典外子键）', same(outCb, jCb), JSON.stringify(outCb))
bc('callback 排在导出 JSON 末尾', Object.keys(outCb).at(-1) === 'callback', Object.keys(outCb).join(','))
bc('callback 不在 meta._extra 里重复存一份',
  !Object.prototype.hasOwnProperty.call(stCb.meta._extra, 'callback'))
bc('空 callback 块输出 {}，不擅自注入默认值',
  same(m.buildConfig(m.stateFromJson({ items: [], callback: {} })).callback, {}))

/* 7.4 坏值不当场改写：原样保留 + 校验报错 */
for (const [label, bad] of [['数组', ['x']], ['字符串', 'oops'], ['null', null]]) {
  const j = { name: 'X', version: 1, items: [], callback: bad }
  const stBad = m.stateFromJson(j)
  bc(`callback 写成${label}：不结构化、导入→导出仍无损`,
    stBad.includeCallback === false && same(m.buildConfig(stBad), j), JSON.stringify(m.buildConfig(stBad)))
  bc(`callback 写成${label}：校验给出 error`,
    cbIssues(stBad).some(x => x.level === 'error' && x.field === 'callback'))
}

/* 7.5 校验引擎 */
function cbState(fields, items = []) {
  const st = m.stateFromJson({ items, callback: {} })
  for (const [k, v] of Object.entries(fields)) {
    m.setInclude(st.callback, m.CALLBACK_FIELD_MAP[k], true)
    st.callback[k] = v
  }
  return st
}
bc('合法 callback 全字段：0 错误 0 提醒',
  cbIssues(cbState({ enabled: true, max: 5, maxDepth: 5, allow: [], onQuiet: 'popup', popup: 'custom' })).length === 0,
  JSON.stringify(cbIssues(cbState({ enabled: true, max: 5, maxDepth: 5, allow: [], onQuiet: 'popup', popup: 'custom' }))))
bc('enabled 写成字符串被拦成 error',
  cbIssues(cbState({ enabled: 'false' })).some(x => x.level === 'error' && x.field === 'enabled'))
for (const [label, val, re] of [
  ['max=0', 0, /夹成 1/], ['maxDepth=25', 25, /超出 1~20/],
  ['max 非数字', 'abc', /不是数字/], ['max 小数', 2.5, /不是整数/]
]) {
  const key = label.startsWith('maxDepth') ? 'maxDepth' : 'max'
  bc(label + ' 给出 warn 而非 error',
    cbIssues(cbState({ [key]: val })).some(x => x.level === 'warn' && x.field === key && re.test(x.msg)),
    JSON.stringify(cbIssues(cbState({ [key]: val })).map(x => x.msg)))
}
bc('allow 不是数组 / 含非字符串 → error',
  cbIssues(cbState({ allow: 'a' })).some(x => x.level === 'error' && x.field === 'allow') &&
  cbIssues(cbState({ allow: [1] })).some(x => x.level === 'error' && x.field === 'allow'))
const realItems = [{ id: 'open-backup-dir', name: '备份', type: 'app', target: 'C:\\x.exe' }]
bc('allow 引用不存在的条目 id → warn；大小写不同的现有 id 不报',
  cbIssues(cbState({ allow: ['ghost'] }, realItems)).some(x => x.level === 'warn' && /白名单/.test(x.msg)) &&
  cbIssues(cbState({ allow: ['OPEN-BACKUP-DIR'] }, realItems)).length === 0)
bc('onQuiet 写错值 → warn（按 notify 处理）',
  cbIssues(cbState({ onQuiet: 'loud' })).some(x => x.level === 'warn' && x.field === 'onQuiet'))
bc('enabled:false 同时写其它字段 → 提醒不生效',
  cbIssues(cbState({ enabled: false, max: 3 })).some(x => x.level === 'warn' && /不生效/.test(x.msg)))
const stUnknown = cbState({})
stUnknown.callback._extra.futureKey = 1
bc('callback 内字典外子键 → warn（会原样写出但不被读取）',
  cbIssues(stUnknown).some(x => x.level === 'warn' && x.field === 'futureKey'))

/* 7.6 合并导入：顶层 callback 一律保留现有（合并只动三个数组） */
const curCb = m.stateFromJson({ name: 'cur', version: 1, items: [], callback: { max: 7 } })
const incCb = m.stateFromJson({ name: 'inc', version: 9, items: [], callback: { max: 2, onQuiet: 'popup' } })
for (const policy of ['keep', 'replace']) {
  const { state: ms } = m.mergeStates(curCb, incCb, policy)
  bc(`合并策略 ${policy}：保留现有 callback`,
    ms.includeCallback === true && ms.callback.max === 7 && !ms.callback._include.onQuiet &&
    ms.meta.name === 'cur')
}
bc('合并预览不把 callback 列进冲突清单',
  m.analyzeMerge(curCb, incCb, 'keep').conflictIds.length === 0)

/* 7.7 顺带对齐的上游文案口径 */
bc('jsonfile 文案已补 YAML / TOML', /YAML \/ TOML/.test(m.TYPE_MAP.jsonfile.desc))
bc('headers 文案已补 download 也走动态值展开', /download 只有 headers/.test(m.ITEM_FIELD_MAP.headers.desc))
bc('savePath 缺省口径改为 %USERPROFILE%\\Downloads',
  /%USERPROFILE%\\Downloads/.test(m.ITEM_FIELD_MAP.savePath.format))
bc('at / every 文案已补宽松写法',
  /时、分可只写一位/.test(m.SCHEDULE_FIELDS.find(f => f.key === 'at').format) &&
  /纯数字/.test(m.SCHEDULE_FIELDS.find(f => f.key === 'every').format))
console.log(`  → callback / 文案口径用例 ${bPass} 通过 / ${bFail} 失败`)

/* ---------------------------------------------- 8. 跟进 32ede80 / 03086ae / 713398e / d76e27b */
console.log('\n🧬 popup / 内置变量 / 设备指纹检查：')
let dPass = 0
let dFail = 0
const dc = (name, cond, extra) => {
  if (cond) { dPass += 1; console.log('  ✅ ' + name) }
  else { dFail += 1; console.log('  ❌ ' + name + (extra ? ' | ' + extra : '')); process.exitCode = 1 }
}

/* 8.1 callback.popup（03086ae） */
dc('CALLBACK_POPUP 四个选项，别名集合与 cbCfg() 一致',
  m.CALLBACK_POPUP.map(o => o.value).join(',') === 'native,custom,gui,window' &&
  m.CALLBACK_POPUP_CUSTOM.join(',') === 'custom,gui,window')
for (const v of ['native', 'custom', 'gui', 'window']) {
  const j = { items: [], callback: { popup: v } }
  dc(`popup=${v}：导入→导出逐字段无损`, same(m.buildConfig(m.stateFromJson(j)), j))
  dc(`popup=${v}：校验 0 提醒`, cbIssues(m.stateFromJson(j)).length === 0,
    JSON.stringify(cbIssues(m.stateFromJson(j)).map(x => x.msg)))
}
dc('popup 大小写不敏感（CUSTOM 不报）', cbIssues(cbState({ popup: 'CUSTOM' })).length === 0)
for (const [label, bad] of [['msgbox', 'msgbox'], ['数字', 1], ['拼错', 'costom']]) {
  dc(`popup 写成${label} → warn「回落 native」`,
    cbIssues(cbState({ popup: bad })).some(x => x.level === 'warn' && x.field === 'popup' && /native/.test(x.msg)),
    JSON.stringify(cbIssues(cbState({ popup: bad })).map(x => x.msg)))
}
dc('enabled:false 同时写 popup 也提醒不生效',
  cbIssues(cbState({ enabled: false, popup: 'custom' })).some(x => /不生效/.test(x.msg)))
dc('空 callback 仍输出 {}，不注入 popup 默认值',
  same(m.buildConfig(m.stateFromJson({ items: [], callback: {} })).callback, {}))

/* 8.2 内置变量清单与扫描口径（713398e / d76e27b） */
dc('BUILTIN_KEYS 为上游的 8 个键',
  [...m.BUILTIN_KEYS].join(',') === 'config,config.json,config.raw,config.b64,fp,fp.short,fp.bound,fp.parts',
  [...m.BUILTIN_KEYS].join(','))
dc('BUILTIN_VALUES 8 条与键集合一一对应',
  m.BUILTIN_VALUES.length === 8 &&
  m.BUILTIN_VALUES.every(v => m.BUILTIN_KEYS.has(v.tpl.replace(/^\{\{@|\}\}$/g, ''))))
dc('DYNAMIC_VALUES 补到 24 条，含 machine 与 date/time/utc',
  m.DYNAMIC_VALUES.length === 24 &&
  ['{{#machine}}', '{{#machine:short}}', '{{#date}}', '{{#time}}', '{{#utc}}']
    .every(t => m.DYNAMIC_VALUES.some(d => d.tpl === t)))
dc('TPL_RE 认名字两侧空格、跳过 @ 内置变量与 # 动态值、剔除转义口',
  same(m.collectTemplateVars('{{ a }} {{ @config }} {{#ts}} {{{{@fp}}}} {{bad.name}}'), ['a', 'bad.name']),
  JSON.stringify(m.collectTemplateVars('{{ a }} {{ @config }} {{#ts}} {{{{@fp}}}} {{bad.name}}')))
dc('宽正则抓到拼错的 @ 变量，且不把转义口当引用',
  same(m.collectBuiltinRefs('{{@config}} {{@confg}} {{@config:json}} {{{{@fp}}}}'),
    ['@config', '@confg', '@config:json']),
  JSON.stringify(m.collectBuiltinRefs('{{@config}} {{@confg}} {{@config:json}} {{{{@fp}}}}')))

const itemWith = extra => m.stateFromJson({ items: [{
  id: 'bk', name: '备份', type: 'webhook',
  target: 'https://api.example.com/snapshot', method: 'POST', ...extra
}] })
const itemErrs = extra => m.validateAll(itemWith(extra)).filter(x => x.level === 'error')
const itemWarns = extra => m.validateAll(itemWith(extra)).filter(x => x.level === 'warn')

dc('itemTemplateVars 对纯内置变量返回空（不算 params 变量）',
  m.itemTemplateVars(itemWith({ body: { snapshot: '{{@config}}' } }).items[0]).length === 0)
dc('合法内置变量：0 错误，且没声明 params 也不提醒',
  itemErrs({ body: { snapshot: '{{@config}}' } }).length === 0 &&
  !itemWarns({ body: { snapshot: '{{@config}}' } }).some(x => x.field === 'params'),
  JSON.stringify(m.validateAll(itemWith({ body: { snapshot: '{{@config}}' } })).map(x => x.msg)))
dc('{{@fp.bound}} / {{@fp.parts}} 合法',
  itemErrs({ body: '{{@fp.bound}} {{@fp.parts}}' }).length === 0)
dc('内置变量与 params 混用不算「未声明」',
  itemErrs({ body: '{{@config}} {{who}}', params: [{ name: 'who' }] }).length === 0,
  JSON.stringify(itemErrs({ body: '{{@config}} {{who}}', params: [{ name: 'who' }] }).map(x => x.msg)))
for (const bad of ['@confg', '@config.txt', '@config:json']) {
  dc(`拼错的 {{${bad}}} → error 拦下`,
    itemErrs({ body: '{{' + bad + '}}' }).some(x => /不是合法的内置变量/.test(x.msg)),
    JSON.stringify(itemErrs({ body: '{{' + bad + '}}' }).map(x => x.msg)))
}
dc('{{{{@config}}}} 是逃生口，不报内置变量错误',
  itemErrs({ body: '{{{{@config}}}}' }).length === 0)
dc('headers 里用 {{@config}} → 提醒改用 .b64',
  itemWarns({ headers: { 'X-Config': '{{@config}}' } }).some(x => x.field === 'headers' && /b64/.test(x.msg)))
dc('headers 里用 {{@config.b64}} → 不提醒',
  !itemWarns({ headers: { 'X-Config': '{{@config.b64}}' } }).some(x => /b64/.test(x.msg)))
dc('multipart 里用 {{@config}} → 提醒 boundary 风险',
  itemWarns({ multipart: { field: 'f', path: '{{@config}}' } })
    .some(x => x.field === 'multipart' && /boundary/.test(x.msg)))

/* 8.3 文案口径 */
dc('模板四条边界第 1 条补上内置变量例外',
  /内置变量/.test(m.TEMPLATE_RULES[0]) && /@config/.test(m.TEMPLATE_RULES[0]))
dc('单花括号动态值清单补了 {machine}',
  m.DYNAMIC_RULES.some(r => r.includes('{machine}')))
dc('CALLBACK_RULES 含 args / params、响应模板与两套弹窗',
  m.CALLBACK_RULES.length === 14 &&
  m.CALLBACK_RULES.some(r => r.includes('args') && r.includes('params')) &&
  m.CALLBACK_RULES.some(r => r.includes('{{body.a.b}}')) &&
  m.CALLBACK_RULES.some(r => r.includes('callback.popup')))
dc('BUILTIN_RULES 覆盖拼错拦截 / .b64 头 / multipart 禁忌 / fp 不是秘密',
  m.BUILTIN_RULES.length >= 10 &&
  m.BUILTIN_RULES.some(r => /拼错/.test(r)) && m.BUILTIN_RULES.some(r => /b64/.test(r)) &&
  m.BUILTIN_RULES.some(r => /multipart/.test(r)) && m.BUILTIN_RULES.some(r => /不是秘密/.test(r)))
dc('README_NOTES 补内置变量与两套设备指纹，回调默认值含 popup',
  m.README_NOTES.some(n => /内置变量/.test(n.title)) &&
  m.README_NOTES.some(n => /设备指纹/.test(n.title)) &&
  m.README_NOTES.some(n => /popup=native/.test(n.text)))
console.log(`  → popup / 内置变量 / 指纹用例 ${dPass} 通过 / ${dFail} 失败`)

/* ---------------------------------------------- 9. bindIp（绑定源 IP / libcurl 通道） */
console.log('\n🌐 bindIp（绑定源 IP）检查：')
let ePass = 0
let eFail = 0
const ec = (name, cond, extra) => {
  if (cond) { ePass += 1; console.log('  ✅ ' + name) }
  else { eFail += 1; console.log('  ❌ ' + name + (extra ? ' | ' + extra : '')); process.exitCode = 1 }
}
ec('ITEM_FIELDS 含 bindIp，webhook / download 共用',
  !!m.ITEM_FIELD_MAP.bindIp && m.ITEM_FIELD_MAP.bindIp.applies.join(',') === 'webhook,download')
ec('新建 webhook 条目不写 bindIp（缺省仍走 WinHttp）',
  !('bindIp' in m.serializeItem(m.createItem('webhook'))) &&
  !('bindIp' in m.serializeItem(m.createItem('download'))))
ec('bindIp 空串：0 错误 0 提醒',
  m.validateAll(itemWith({ bindIp: '' })).length === 0,
  JSON.stringify(m.validateAll(itemWith({ bindIp: '' })).map(x => x.msg)))
for (const ip of ['127.0.0.1', '192.168.1.3', '::1', 'fe80::1', '[::1]', 'fe80::1%12']) {
  ec(`bindIp=${ip}：合法 IP，0 提醒`,
    !itemWarns({ bindIp: ip }).some(x => x.field === 'bindIp'))
}
for (const bad of ['eth0', '192.168.1.999', 'not-an-ip', '10.0.0.1.2']) {
  ec(`bindIp=${bad}：不像 IP → warn 且指向 curl 45`,
    itemWarns({ bindIp: bad }).some(x => x.field === 'bindIp' && /curl 45/.test(x.msg)))
}
ec('bindIp 写成数字 → error（会被当成没写）',
  m.validateAll(itemWith({ bindIp: 123 })).some(x => x.level === 'error' && x.field === 'bindIp'))
const dlBind = m.stateFromJson({ items: [{
  id: 'dl', name: '下载', type: 'download', target: 'https://example.com/a.bin', bindIp: '127.0.0.1'
}] })
ec('download 条目写 bindIp：导入→导出无损、0 校验问题',
  same(m.buildConfig(dlBind).items[0].bindIp, '127.0.0.1') &&
  m.validateAll(dlBind).length === 0,
  JSON.stringify(m.validateAll(dlBind).map(x => x.msg)))
ec('bindIp 文案写清 WinHttp / libcurl 切换与环境变量代理口径',
  /WinHttp/.test(m.ITEM_FIELD_MAP.bindIp.desc) &&
  /libcurl/.test(m.ITEM_FIELD_MAP.bindIp.desc) &&
  /http_proxy/.test(m.ITEM_FIELD_MAP.bindIp.desc) &&
  /不继承系统代理/.test(m.ITEM_FIELD_MAP.bindIp.desc))
console.log(`  → bindIp 用例 ${ePass} 通过 / ${eFail} 失败`)

/* ---------------------------------------------- 10. resolve（域名解析指向 / curl --resolve） */
console.log('\n🧭 resolve（域名解析指向）检查：')
let fPass = 0
let fFail = 0
const fc = (name, cond, extra) => {
  if (cond) { fPass += 1; console.log('  ✅ ' + name) }
  else { fFail += 1; console.log('  ❌ ' + name + (extra ? ' | ' + extra : '')); process.exitCode = 1 }
}
const resErrs = (extra, base) => m.validateAll(m.stateFromJson({ items: [{
  id: 'rs', name: '解析', type: 'webhook', target: 'https://api.example.com/snapshot', ...(base || {}), ...extra
}] })).filter(x => x.field === 'resolve')
fc('ITEM_FIELDS 含 resolve，webhook / download 共用，kind=kv',
  !!m.ITEM_FIELD_MAP.resolve && m.ITEM_FIELD_MAP.resolve.applies.join(',') === 'webhook,download' &&
  m.ITEM_FIELD_MAP.resolve.kind === 'kv')
fc('新建条目默认不写 resolve（缺省仍走 WinHttp）',
  !('resolve' in m.serializeItem(m.createItem('webhook'))) &&
  !('resolve' in m.serializeItem(m.createItem('download'))))
fc('对象写法（省略端口，https 补 443）：0 错误',
  resErrs({ resolve: { 'api.example.com': '127.0.0.1' } }).length === 0,
  JSON.stringify(resErrs({ resolve: { 'api.example.com': '127.0.0.1' } }).map(x => x.msg)))
fc('对象写法带端口 + IPv6（含 %scope）：0 错误',
  resErrs({ resolve: { 'api.example.com:443': '::1' } }).length === 0 &&
  resErrs({ resolve: { 'api.example.com': 'fe80::1%12' } }).length === 0,
  JSON.stringify(resErrs({ resolve: { 'api.example.com:443': '::1' } }).map(x => x.msg)))
fc('数组写法（curl 风格）+ 重定向附加主机：0 错误',
  resErrs({ resolve: ['api.example.com:443:127.0.0.1', 'login.example.com:443:[::1]'] }).length === 0)
fc('单条字符串写法：0 错误',
  resErrs({ resolve: 'api.example.com:443:127.0.0.1' }).length === 0)
fc('download 条目也能用 resolve：0 错误',
  m.validateAll(m.stateFromJson({ items: [{
    id: 'rsd', name: '下载解析', type: 'download', target: 'https://api.example.com/a.bin',
    resolve: { 'api.example.com': '127.0.0.1' }
  }] })).filter(x => x.field === 'resolve').length === 0)
fc('host:port 对不上 target → error（会静默走 DNS）',
  resErrs({ resolve: { 'other.example.com': '127.0.0.1' } }).some(x => /没有匹配目标主机的条目/.test(x.msg)),
  JSON.stringify(resErrs({ resolve: { 'other.example.com': '127.0.0.1' } }).map(x => x.msg)))
fc('地址不是 IP（localhost）→ error',
  resErrs({ resolve: { 'api.example.com': 'localhost' } }).some(x => /地址不是 IPv4 \/ IPv6 字面量/.test(x.msg)))
fc('数组条目缺一段 → error 格式不对',
  resErrs({ resolve: ['api.example.com:127.0.0.1'] }).some(x => /格式不对/.test(x.msg)))
fc('端口越界 → error',
  resErrs({ resolve: { 'api.example.com:70000': '127.0.0.1' } }).some(x => /端口不合法/.test(x.msg)))
fc('同一 host:port 两个地址 → error',
  resErrs({ resolve: ['api.example.com:443:127.0.0.1', 'api.example.com:443:127.0.0.2'] })
    .some(x => /写了多个地址/.test(x.msg)))
fc('对象的值不是字符串 → error',
  resErrs({ resolve: { 'api.example.com': 123 } }).some(x => /地址必须是字符串/.test(x.msg)))
const rsObj = m.stateFromJson({ items: [{
  id: 'rso', name: '解析', type: 'webhook', target: 'https://api.example.com/x',
  resolve: { 'api.example.com:443': '127.0.0.1' }
}] })
fc('对象写法 导入→导出逐字段无损', same(m.buildConfig(rsObj).items[0].resolve, { 'api.example.com:443': '127.0.0.1' }))
const rsArr = m.stateFromJson({ items: [{
  id: 'rsa', name: '解析', type: 'webhook', target: 'https://api.example.com/x',
  resolve: ['api.example.com:443:127.0.0.1']
}] })
fc('数组写法 导入→导出逐字段无损', same(m.buildConfig(rsArr).items[0].resolve, ['api.example.com:443:127.0.0.1']))
fc('resolve 文案写清 WinHttp / libcurl / 不继承系统代理 / 可与 bindIp 同用',
  /WinHttp/.test(m.ITEM_FIELD_MAP.resolve.desc) &&
  /libcurl/.test(m.ITEM_FIELD_MAP.resolve.desc) &&
  /不继承系统代理/.test(m.ITEM_FIELD_MAP.resolve.desc) &&
  /bindIp/.test(m.ITEM_FIELD_MAP.resolve.desc))
console.log(`  → resolve 用例 ${fPass} 通过 / ${fFail} 失败`)

console.log('\n完成。')
