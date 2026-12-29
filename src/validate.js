/**
 * 校验引擎
 * 口径与 ui/app.js 的 normalizeItem / normalizeSchedules / parseAt / parseDays /
 * parseEvery 保持一致；README 里明确「只有布尔 false/true 才生效」的地方按出错处理。
 *
 * 返回 [{ level: 'error' | 'warn', where, field, msg }]
 */
import {
  ITEM_FIELDS, ITEM_FIELD_MAP, GROUP_FIELDS, SCHEDULE_FIELDS, PARAM_FIELDS,
  TOP_FIELDS, ALL_TYPES, HTTP_METHODS, ON_EXISTS, PARAM_TYPES,
  TEMPLATE_FIELDS, fieldApplies, DAY_OPTIONS,
  BUILTIN_KEYS, CALLBACK_POPUP_CUSTOM
} from './schema.js'
import { itemTemplateVars, itemBuiltinRefs } from './model.js'

const ID_RE = /^[A-Za-z0-9_.-]+$/
const COLOR_RE = /^(#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|rgba|hsl|hsla)\(.*\)|(?:transparent|currentColor|[a-z]+))$/i
const AT_RE = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

/** Windows 上的 libcurl 只认 IP 字面量（IPv4 / IPv6，可带 [..] 与 %scope），不认网卡名 */
function stripIpv6Bracket(s) {
  return String(s || '').trim().replace(/^\[/, '').replace(/\]$/, '')
}
function looksLikeIp(s) {
  const v = stripIpv6Bracket(s)
  if (IPV4_RE.test(v)) return true
  const core = v.replace(/%.*$/, '')
  return core.includes(':') && /^[0-9a-fA-F:.]+$/.test(core) && core.split('::').length <= 2
}
function looksLikeIpv6(s) {
  const v = stripIpv6Bracket(s)
  return !IPV4_RE.test(v) && v.includes(':') && /^[0-9a-fA-F:.]+$/.test(v.replace(/%.*$/, ''))
}

/**
 * resolve 校验，口径对齐 wv2-launcher ui/app.js 的 parseResolve：
 * 支持对象 {"host[:port]": "IP"} / 数组 ["host:port:IP"] / 单条字符串。
 * 返回错误说明数组（与上游不同之处：target 能解析出主机时会顺手查「有没有匹配的 host:port」）。
 */
function resolveErrors(raw, target) {
  const errs = []
  if (raw == null || raw === '') return errs
  const mScheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(String(target || '').trim())
  const scheme = mScheme ? mScheme[1].toLowerCase() : ''
  const defPort = scheme === 'https' ? 443 : (scheme === 'http' ? 80 : 0)
  const seen = {}
  const pairs = []
  const add = (label, host, port, addr) => {
    const h = String(host == null ? '' : host).trim().toLowerCase()
    let p = String(port == null ? '' : port).trim()
    const a = stripIpv6Bracket(addr)
    if (!h || /[\s/?#@:\[\]]/.test(h)) { errs.push(`${label}：主机名不合法（${h}）`); return }
    if (p === '') {
      if (!defPort) { errs.push(`${label}：没写端口，且 target 不是 http(s) 地址，补不出默认端口`); return }
      p = String(defPort)
    }
    if (!/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535) { errs.push(`${label}：端口不合法（${p}）`); return }
    if (!looksLikeIp(a)) { errs.push(`${label}：地址不是 IPv4 / IPv6 字面量（${a}）`); return }
    const key = `${h}:${Number(p)}`
    const line = `${key}:${looksLikeIpv6(a) ? `[${a}]` : a}`
    if (seen[key] && seen[key] !== line) { errs.push(`${label}：同一个 ${key} 写了多个地址`); return }
    if (!seen[key]) { seen[key] = line; pairs.push([h, Number(p)]) }
  }
  const parseLine = s => {
    const t = String(s == null ? '' : s).trim()
    if (!t) return
    const p1 = t.indexOf(':')
    const rest = p1 > 0 ? t.slice(p1 + 1) : ''
    const p2 = rest.indexOf(':')
    if (p1 < 1 || p2 < 1) { errs.push(`resolve 条目格式不对（${t}），应为 host:port:地址`); return }
    add(`resolve「${t}」`, t.slice(0, p1), rest.slice(0, p2), rest.slice(p2 + 1))
  }
  if (Array.isArray(raw)) {
    raw.forEach(x => parseLine(x))
  } else if (typeof raw === 'object') {
    Object.keys(raw).forEach(k => {
      const key = String(k).trim()
      const v = raw[k]
      if (typeof v !== 'string') { errs.push(`resolve「${key}」：地址必须是字符串`); return }
      const ci = key.indexOf(':')
      if (ci >= 0) add(`resolve「${key}」`, key.slice(0, ci), key.slice(ci + 1), v)
      else add(`resolve「${key}」`, key, '', v)
    })
  } else if (typeof raw === 'string') {
    parseLine(raw)
  } else {
    errs.push('resolve 必须是对象、字符串数组或字符串。')
  }
  if (!errs.length && pairs.length) {
    const mUrl = /^https?:\/\/(?:[^/?#@]*@)?(\[[^\]]+\]|[^/?#:]+)(?::(\d+))?/i.exec(String(target || '').trim())
    if (mUrl && !mUrl[1].includes('{')) {
      const host = mUrl[1].replace(/^\[|\]$/g, '').toLowerCase()
      const schemeFromUrl = /^([a-z][a-z0-9+.-]*):/i.exec(String(target).trim())
      const port = mUrl[2] ? Number(mUrl[2]) : ((schemeFromUrl && schemeFromUrl[1].toLowerCase() === 'https') ? 443 : 80)
      if (!pairs.some(([h, p]) => h === host && p === port)) {
        errs.push(`resolve 里没有匹配目标主机的条目：${host}:${port}（需要写成 ${host}:${port}:地址）`)
      }
    }
  }
  return errs
}
const EVERY_RE = /^(\d+(?:\.\d+)?)\s*(s|m|h|秒|分|分钟|小时)?$/i
const DAY_KEYS = new Set([
  ...DAY_OPTIONS.map(d => d.value),
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
  '周日', '周天', '周一', '周二', '周三', '周四', '周五', '周六', '日', '一', '二', '三', '四', '五', '六',
  'weekdays', 'workday', '工作日', 'weekend', '周末', '每天', 'daily', '*', 'all', '0', '1', '2', '3', '4', '5', '6'
])

function included(obj, key) {
  const f = ITEM_FIELD_MAP[key]
  return !!(f?.required || obj._include?.[key])
}

function val(obj, key) {
  return obj[key]
}

/**
 * multipart 归一化判空，口径对齐 wv2-launcher/ui/app.js 的 normalizeMultipart：
 * 三种写法都认，返回 null 表示「配了但没一个能用的文件 / 普通字段」，
 * 这时程序会静默退化成普通 body —— 正是上游注释里点名最难查的坑。
 */
function normalizeMultipartForCheck(mp) {
  if (mp == null || typeof mp !== 'object') return null
  let arr
  let fields = null
  if (Array.isArray(mp)) arr = mp
  else if (Array.isArray(mp.files)) { arr = mp.files; fields = mp.fields }
  else if (mp.path || mp.file) arr = [mp]
  else arr = []
  const files = arr.filter(f => f && typeof f === 'object' && (f.path || f.file))
  const fieldKeys = (fields && typeof fields === 'object' && !Array.isArray(fields)) ? Object.keys(fields) : []
  if (!files.length && !fieldKeys.length) return null
  return { files, fieldKeys }
}

export function validateAll(state) {
  const issues = []
  const push = (level, where, field, msg) => issues.push({ level, where, field, msg })

  /* ---------------- 顶层 ---------------- */
  if (state.meta._include?.name && !String(state.meta.name ?? '').trim()) {
    push('warn', '顶层', 'name', '配置名称为空；这个字段只是元数据，启动器不读取。')
  }
  if (state.meta._include?.version) {
    const v = Number(state.meta.version)
    if (!Number.isInteger(v) || v < 1) push('error', '顶层', 'version', 'version 必须是 ≥ 1 的整数。')
  }

  /* ---------------- 顶层 callback（上游 d48be68） ----------------
     口径对齐 ui/app.js 的 cbCfg() / cbPlan()：夹 1~20、非数字退默认、
     allow 小写比对、onQuiet 只认 popup。写错大多是「被静默处理」而不是报错，
     所以这里以 warn 为主，只有类型硬错才升级成 error。 */
  const cbWhere = '顶层 · callback'
  if (Object.prototype.hasOwnProperty.call(state.meta._extra || {}, 'callback')) {
    push('error', cbWhere, 'callback',
      'callback 必须是对象 {...}；现在这个值不是对象，启动器的 cbCfg() 会整块忽略它。')
  }
  if (state.includeCallback) {
    const cb = state.callback || {}
    const inc = k => !!cb._include?.[k]

    if (inc('enabled') && typeof cb.enabled !== 'boolean') {
      push('error', cbWhere, 'enabled', 'enabled 必须是布尔 true/false；只有布尔 false 才会关闭回调，写成字符串 / 数字一律按启用。')
    }
    for (const k of ['max', 'maxDepth']) {
      if (!inc(k)) continue
      const v = cb[k], n = Number(v)
      if (v === '' || v == null || !Number.isFinite(n)) {
        push('warn', cbWhere, k, `${k} 不是数字，程序会退回默认值 5。`)
      } else if (!Number.isInteger(n)) {
        push('warn', cbWhere, k, `${k}=${n} 不是整数，程序会取整并夹进 1~20。`)
      } else if (n < 1 || n > 20) {
        push('warn', cbWhere, k, `${k}=${n} 超出 1~20，程序会夹成 ${Math.max(1, Math.min(20, n))}（写 0 不是「禁用」）。`)
      }
    }
    if (inc('allow')) {
      const list = cb.allow
      if (!Array.isArray(list)) {
        push('error', cbWhere, 'allow', 'allow 必须是字符串数组；写成别的类型会被当成空数组（不限制）。')
      } else {
        if (list.some(x => typeof x !== 'string')) {
          push('error', cbWhere, 'allow', 'allow 里只能放字符串（条目 id）；非字符串会被 String() 强转。')
        }
        const ids = new Set(state.items.map(i => String(i.id ?? '').trim().toLowerCase()).filter(Boolean))
        list.filter(x => typeof x === 'string' && x.trim()).forEach(x => {
          if (ids.size && !ids.has(x.trim().toLowerCase())) {
            push('warn', cbWhere, 'allow', `白名单里的「${x}」不是现有条目的 id；回调 run 它时会被静默跳过（只记日志）。`)
          }
        })
      }
    }
    if (inc('onQuiet')) {
      const v = String(cb.onQuiet ?? '')
      if (!['notify', 'popup'].includes(v.toLowerCase())) {
        push('warn', cbWhere, 'onQuiet', `onQuiet 只能是 notify / popup；「${v}」会按 notify 处理（只有 popup 才改变行为）。`)
      }
    }
    if (inc('popup')) {
      const v = cb.popup
      const known = ['native', ...CALLBACK_POPUP_CUSTOM]
      if (typeof v !== 'string' || !known.includes(v.trim().toLowerCase())) {
        push('warn', cbWhere, 'popup',
          `popup 只认 native / custom / gui / window（大小写不敏感）；「${String(v)}」会被静默回落成 native。`)
      }
    }
    if (inc('enabled') && cb.enabled === false &&
        ['max', 'maxDepth', 'allow', 'onQuiet', 'popup'].some(inc)) {
      push('warn', cbWhere, 'enabled', 'enabled:false 时整块回调被忽略，其余字段写了也不生效。')
    }
    for (const k of Object.keys(cb._extra || {})) {
      push('warn', cbWhere, k, `callback.${k} 不在上游字段表里，会原样写进 JSON，但启动器不会读取。`)
    }
  }

  /* ---------------- 分组 ---------------- */
  const groupIds = new Set()
  state.groups.forEach((g, i) => {
    const where = `分组 #${i + 1} · ${g.id || '未命名'}`
    const id = String(g.id ?? '').trim()
    if (!id) push('error', where, 'id', 'id 必填；没有 id 的分组会被程序直接忽略。')
    else if (groupIds.has(id)) push('error', where, 'id', `分组 id「${id}」重复。`)
    else groupIds.add(id)
    if (g._include?.name && typeof g.name !== 'string') push('error', where, 'name', 'name 必须是字符串。')
  })

  /* ---------------- 条目 ---------------- */
  const itemIds = new Set()
  const itemNames = []
  const itemKeywords = new Set()

  state.items.forEach((it, i) => {
    const where = `条目 #${i + 1} · ${it.name || it.id || '未命名'}`
    const type = it.type

    // id
    const id = String(it.id ?? '').trim()
    if (!id) push('error', where, 'id', 'id 必填；ql run、schedules.run、usage.json 都靠它认条目。')
    else {
      if (!ID_RE.test(id)) push('warn', where, 'id', `id「${id}」建议只用字母、数字、_ . -，避免命令行 / 模板里出岔子。`)
      if (itemIds.has(id)) push('error', where, 'id', `id「${id}」与其他条目重复。`)
      else itemIds.add(id)
    }

    // name
    if (!String(it.name ?? '').trim()) push('error', where, 'name', 'name 必填（显示名，也是搜索主字段）。')
    else itemNames.push(String(it.name).trim())
    if (Array.isArray(it.keywords)) {
      it.keywords.filter(k => typeof k === 'string' && k.trim()).forEach(k => itemKeywords.add(k.trim()))
    }

    // type
    if (!ALL_TYPES.includes(type)) push('error', where, 'type', `type「${type}」不在支持的 8 种类型里。`)

    // target
    const target = String(it.target ?? '').trim()
    if (!target) {
      push('error', where, 'target', 'target 必填。')
    } else if (type === 'webhook' || type === 'download') {
      if (!/^https?:\/\//i.test(target)) {
        const hasTpl = /\{\{[\w.-]+\}\}/.test(target)
        push(hasTpl ? 'warn' : 'error', where, 'target',
          hasTpl
            ? '目标含模板变量，替换后必须仍是完整的 http(s) 地址。'
            : `${type} 的 target 必须是 http(s) 地址（原样传给 WinHttp，不会被当路径改写）。`)
      }
    } else if (type === 'cmd') {
      if (/\bcmd\s+\/[ck]\b/i.test(target)) {
        push('warn', where, 'target', 'cmd 类型会自动套一层 cmd /s /k，别自己再写 cmd /k；&& 直接写、不用转义。')
      }
    }

    // 已写入但对当前 type 无意义的字段：不丢数据，但提醒一声
    for (const f of ITEM_FIELDS) {
      if (!fieldApplies(f, type) && included(it, f.key)) {
        push('warn', where, f.key, `${f.key} 通常只对 ${f.applies.join(' / ')} 有意义，当前 type=${type}；仍会原样写进 JSON，可在编辑器里移除。`)
      }
    }

    // 只对「已写入且适用于当前 type」的字段做格式校验
    for (const f of ITEM_FIELDS) {
      if (!fieldApplies(f, type)) continue
      if (!included(it, f.key)) continue
      const v = val(it, f.key)
      switch (f.key) {
        case 'accent':
          if (v !== '' && !COLOR_RE.test(String(v))) {
            push('warn', where, 'accent', `「${v}」不像合法 CSS 颜色，推荐 #RRGGBB（如 #4f8cff）。`)
          }
          break
        case 'keywords':
          if (!Array.isArray(v)) push('error', where, 'keywords', 'keywords 必须是字符串数组。')
          else if (v.some(k => typeof k !== 'string')) push('error', where, 'keywords', 'keywords 里只能放字符串。')
          break
        case 'timeout': {
          const n = Number(v)
          if (!Number.isFinite(n) || n <= 0) push('error', where, 'timeout', 'timeout 必须是 > 0 的数字（秒）。')
          else if (n > 120) push('error', where, 'timeout', `timeout ${n} 超过上限 120，程序会截断成 120。`)
          break
        }
        case 'method':
          if (!HTTP_METHODS.includes(String(v).toUpperCase())) push('error', where, 'method', `method 只能是 ${HTTP_METHODS.join(' / ')}。`)
          break
        case 'resolve':
          for (const msg of resolveErrors(v, it.target)) push('error', where, 'resolve', msg)
          break
        case 'bindIp': {
          if (typeof v !== 'string') {
            push('error', where, 'bindIp', 'bindIp 必须是字符串（IP 字面量）；写成数字 / 布尔会被当成没写。')
            break
          }
          const s = v.trim()
          if (s && !looksLikeIp(s)) {
            push('warn', where, 'bindIp', `「${v}」不像 IP 字面量（Windows 上的 libcurl 只认 IP，不认网卡名）；运行时会报绑定源 IP 失败（curl 45）。`)
          }
          break
        }
        case 'onExists':
          if (!ON_EXISTS.some(o => o.value === v)) push('error', where, 'onExists', 'onExists 只能是 skip 或 overwrite。')
          break
        case 'body':
          if (type === 'webhook' && ['GET', 'HEAD'].includes(String(it.method || 'GET').toUpperCase()) && v !== '' && v != null) {
            push('warn', where, 'body', `method=${String(it.method).toUpperCase()} 时 body 会被忽略。`)
          }
          break
        case 'query':
        case 'headers':
          if (v != null && typeof v !== 'object') push('error', where, f.key, `${f.key} 必须是对象或字符串数组。`)
          break
        case 'multipart': {
          if (typeof v !== 'object' || v == null) {
            push('error', where, 'multipart', 'multipart 必须是对象或对象数组。')
            break
          }
          if (!normalizeMultipartForCheck(v)) {
            push('error', where, 'multipart', 'multipart 里没有可用的文件（files 每项至少要有 path）；程序会静默退化成普通 body。')
            break
          }
          const arr = Array.isArray(v) ? v
            : Array.isArray(v.files) ? v.files
              : (v.path || v.file ? [v] : [])
          arr.forEach((file, fi) => {
            if (!file || typeof file !== 'object') {
              push('error', where, `multipart[${fi}]`, `第 ${fi + 1} 个文件必须是对象（含 field / path）。`)
            } else if (!String(file.path ?? file.file ?? '').trim()) {
              push('error', where, `multipart[${fi}]`, `第 ${fi + 1} 个文件缺 path（或别名 file）；这一项会被程序直接过滤掉。`)
            }
          })
          if (!Array.isArray(v)) {
            if (v.fields != null && (typeof v.fields !== 'object' || Array.isArray(v.fields))) {
              push('error', where, 'multipart', 'multipart.fields 必须是对象 {"name":"值"}。')
            }
            if (v.files != null && !Array.isArray(v.files)) {
              push('error', where, 'multipart', 'multipart.files 必须是数组。')
            }
          }
          if (included(it, 'body') && it.body !== '' && it.body != null) {
            push('warn', where, 'multipart', '写了 multipart 就整个走它，body 会被忽略；两者都写不报错，但 body 不参与。')
          }
          break
        }
        case 'group':
          if (v && state.includeGroups && !state.groups.some(g => String(g.id) === String(v))) {
            push('warn', where, 'group', `分组「${v}」没有在 groups 里定义；条目会归「未分组」。`)
          }
          break
        case 'enabled':
        case 'hidden':
        case 'pinned':
        case 'backup':
        case 'reload':
          if (typeof v !== 'boolean') {
            push('error', where, f.key, `${f.key} 必须是布尔 true/false；写成字符串或数字一律按缺省值处理。`)
          }
          break
        case 'savePath':
        case 'fileName':
        case 'args':
        case 'workdir':
        case 'subtitle':
        case 'icon':
        case 'jsonPath':
          if (typeof v !== 'string') push('error', where, f.key, `${f.key} 必须是字符串。`)
          break
        default:
          break
      }
    }

    /* params 子表 */
    const paramsOn = included(it, 'params')
    const params = paramsOn && Array.isArray(it.params) ? it.params : []
    const declared = new Set()
    params.forEach((p, pi) => {
      const pw = `${where} → params[${pi + 1}]`
      const pn = String(p.name ?? '').trim()
      if (!pn) push('error', pw, 'name', '参数 name 必填（对应 {{name}}）。')
      else {
        if (!ID_RE.test(pn)) push('error', pw, 'name', `变量名「${pn}」不合法，只能是 [A-Za-z0-9_.-]（# 开头的动态值归 AHK 管）。`)
        if (declared.has(pn)) push('error', pw, 'name', `变量名「${pn}」重复。`)
        declared.add(pn)
      }
      if (p._include?.type && !PARAM_TYPES.some(t => t.value === p.type)) {
        push('warn', pw, 'type', 'type 建议写 path / dir / file 或留空。')
      }
      if (p._include?.optional && typeof p.optional !== 'boolean') push('error', pw, 'optional', 'optional 必须是布尔值。')
      if (p._include?.required && typeof p.required !== 'boolean') push('error', pw, 'required', 'required 必须是布尔值。')
      if (p._include?.optional && p.optional === true && p._include?.required && p.required === true) {
        push('warn', pw, 'required', 'required:true 会覆盖 optional:true（app.js: optional && required !== true）。')
      }
    })

    /* 模板体检（对齐 README「四条边界」） */
    const vars = itemTemplateVars(it)
    if (vars.length) {
      if (params.length) {
        vars.forEach(v => {
          if (!declared.has(v)) {
            const near = [...declared].find(n => n.toLowerCase() === v.toLowerCase())
            push('error', where, 'params', `{{${v}}} 没有在 params 里声明${near ? `（是不是想写 ${near}？）` : ''}；执行时会被拒绝。`)
          }
        })
      } else {
        push('warn', where, 'params', `字段里出现了 {{${vars.join('}} / {{')}}}，但没声明 params —— 会原样直传（也可能本来就是字面量）。`)
      }
    }
    /* 内置变量体检（对齐上游 builtinIssues / hasBuiltin）：
       @ 开头的不算参数，但拼错会在执行前挂成 tplErr 拦下，不能原样发给远端。 */
    const builtinSeen = new Set()
    for (const { field: fk, ref } of itemBuiltinRefs(it)) {
      const name = ref.slice(1)
      if (!BUILTIN_KEYS.has(name)) {
        const key = 'bad:' + fk + ':' + ref
        if (!builtinSeen.has(key)) {
          builtinSeen.add(key)
          push('error', where, fk,
            `{{${ref}}} 不是合法的内置变量，执行前会被拦下；可用 {{@config}} / {{@config.raw}} / {{@config.b64}} / {{@fp}} 一族。`)
        }
        continue
      }
      if (fk === 'headers' && ['config', 'config.json', 'config.raw'].includes(name)) {
        const key = 'hdr:' + name
        if (!builtinSeen.has(key)) {
          builtinSeen.add(key)
          push('warn', where, 'headers', `请求头里 {{@${name}}} 会带换行，请改用 {{@config.b64}}（单行纯 ASCII）。`)
        }
      }
      if (fk === 'multipart' && name.indexOf('config') === 0) {
        const key = 'mp:' + name
        if (!builtinSeen.has(key)) {
          builtinSeen.add(key)
          push('warn', where, 'multipart', `{{@${name}}} 不建议用在 multipart：那一路不走 HdrExpand，哨兵会留在内容里、原文换行还会破坏 boundary；要用就给 .b64。`)
        }
      }
    }

    if (it._include?.workdir && /\{\{\s*@?[\w.-]+\s*\}\}/.test(String(it.workdir))) {
      push('warn', where, 'workdir', 'workdir 不参与模板替换（载入时就展开成绝对路径了），{{x}} 会原样留在路径里。')
    }
    if (type === 'url' || type === 'folder') {
      if (params.length) push('warn', where, 'params', `${type} 类型不接受运行时参数，params 不会生效。`)
    }
  })

  /* ---------------- 定时任务 ---------------- */
  const runTargets = new Set([...itemIds, ...itemNames, ...itemKeywords])
  state.schedules.forEach((s, i) => {
    const where = `定时 #${i + 1} · ${s.id || s.run || '未命名'}`
    const run = String(s.run ?? '').trim()
    if (!run) push('error', where, 'run', 'run 必填（要执行的条目 id / 名称 / 关键词）。')
    else if (!runTargets.has(run)) {
      push('warn', where, 'run', `「${run}」不是现有条目的 id / 名称 / 关键词；带 > 或 @ 语法的写法除外。`)
    }

    const hasAt = !!s._include?.at && String(s.at ?? '').trim() !== '' && (!Array.isArray(s.at) || s.at.length > 0)
    const hasEvery = !!s._include?.every && String(s.every ?? '').trim() !== ''
    if (hasAt && hasEvery) push('error', where, 'at/every', 'at 与 every 只能写一个；这一条会被跳过并记进 sched.log。')
    if (!hasAt && !hasEvery) push('error', where, 'at/every', 'at 与 every 至少要写一个；这一条会被跳过并记进 sched.log。')

    if (hasAt) {
      const arr = Array.isArray(s.at) ? s.at : [s.at]
      arr.forEach((t, ti) => {
        const m = AT_RE.exec(String(t ?? '').trim())
        if (!m) {
          push('error', where, `at[${ti}]`, `「${t}」格式不对，示例 09:30 或 09:30:00。`)
        } else if (+m[1] > 23 || +m[2] > 59 || (m[3] != null && +m[3] > 59)) {
          push('error', where, `at[${ti}]`, `「${t}」超出范围（时 0-23，分 / 秒 0-59）。`)
        }
      })
    }
    if (hasEvery) {
      const m = EVERY_RE.exec(String(s.every).trim())
      if (!m) push('error', where, 'every', `「${s.every}」写法不对，示例 30s / 15m / 2h。`)
      else {
        const n = parseFloat(m[1])
        const u = (m[2] || 's').toLowerCase()
        const sec = (u === 'h' || u === '小时') ? n * 3600 : (u === 'm' || u === '分' || u === '分钟') ? n * 60 : n
        if (sec < 30 || sec > 2592000) push('error', where, 'every', `间隔 ${sec} 秒超出范围（30 秒 ~ 30 天）。`)
      }
    }
    if (s._include?.days) {
      if (hasEvery && !hasAt) push('error', where, 'days', 'days 只能和 at 一起用；与 every 搭配会被判错。')
      const d = s.days
      const list = Array.isArray(d) ? d : [d]
      list.forEach(x => {
        if (!DAY_KEYS.has(String(x ?? '').trim().toLowerCase())) {
          push('error', where, 'days', `「${x}」不是合法星期（mon…sun / 0-6 / weekdays / weekend / 中文）。`)
        }
      })
    }
    ;['runOnStart', 'enabled', 'first'].forEach(k => {
      if (s._include?.[k] && typeof s[k] !== 'boolean') {
        push('error', where, k, `${k} 必须是布尔 true/false；写成字符串或数字一律按缺省处理。`)
      }
    })
    if (s._include?.args && typeof s.args !== 'string') push('error', where, 'args', 'args 必须是字符串。')
  })

  return issues
}

/** 只统计错误（决定「复制」按钮是否提醒） */
export function countErrors(issues) {
  return issues.filter(x => x.level === 'error').length
}
