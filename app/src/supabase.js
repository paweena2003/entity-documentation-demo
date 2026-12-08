// src/supabase.js — ตัวแทน Supabase client สำหรับ Google Apps Script
// ทำเฉพาะส่วนที่ App.jsx ใช้: from().select/insert/update/upsert/delete + eq/neq/lt/gt/in/order/limit/single/maybeSingle,
// rpc, auth (session/signIn/signOut), channel().on().subscribe() (ใช้ polling แทน Realtime)

const POLL_MS = 5000

const call = (payload) =>
  new Promise((resolve, reject) => {
    const run = window.google?.script?.run
    if (!run) return reject(new Error('ต้องเปิดผ่านลิงก์ Web App ของ Apps Script'))
    run
      .withSuccessHandler((text) => resolve(JSON.parse(text)))
      .withFailureHandler((e) => reject(new Error(e?.message ?? String(e))))
      .api(JSON.stringify(payload))
  })

const pick = (row, cols) => {
  if (!cols || cols === '*') return row
  const out = {}
  cols.split(',').forEach((c) => {
    const key = c.trim().replace(/\(.*\)/, '')
    if (key) out[key] = row[key]
  })
  return out
}

class Query {
  constructor(table) {
    this.p = { kind: 'q', table, op: null, cols: '*', filters: [], order: null, limit: null, values: null, returning: false }
    this.mode = 'many'
  }
  select(cols = '*') {
    if (!this.p.op) this.p.op = 'select'
    else this.p.returning = true
    this.p.cols = cols
    return this
  }
  insert(values) { this.p.op = 'insert'; this.p.values = values; return this }
  update(values) { this.p.op = 'update'; this.p.values = values; return this }
  upsert(values) { this.p.op = 'upsert'; this.p.values = values; return this }
  delete() { this.p.op = 'delete'; return this }
  eq(col, val) { this.p.filters.push({ col, op: 'eq', val }); return this }
  neq(col, val) { this.p.filters.push({ col, op: 'neq', val }); return this }
  lt(col, val) { this.p.filters.push({ col, op: 'lt', val }); return this }
  gt(col, val) { this.p.filters.push({ col, op: 'gt', val }); return this }
  in(col, val) { this.p.filters.push({ col, op: 'in', val }); return this }
  order(col, { ascending = true } = {}) { this.p.order = { col, ascending }; return this }
  limit(n) { this.p.limit = n; return this }
  single() { this.mode = 'single'; return this }
  maybeSingle() { this.mode = 'maybe'; return this }
  then(onOk, onErr) { return this.run().then(onOk, onErr) }

  async run() {
    if (!this.p.op) this.p.op = 'select'
    let res
    try {
      res = await call(this.p)
    } catch (e) {
      return { data: null, error: { message: e.message } }
    }
    if (res.error) return { data: null, error: res.error }
    if (this.p.op !== 'select' && !this.p.returning) return { data: null, error: null }

    const rows = (res.data ?? []).map((r) => pick(r, this.p.cols))
    if (this.mode === 'many') return { data: rows, error: null }
    if (rows.length === 1) return { data: rows[0], error: null }
    if (rows.length === 0 && this.mode === 'maybe') return { data: null, error: null }
    return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } }
  }
}

// ---------------- auth ----------------
let session = null
const authListeners = new Set()
const emitAuth = (event) => authListeners.forEach((cb) => cb(event, session))

const loadSession = async () => {
  try {
    const res = await call({ kind: 'session' })
    session = res.data ? { user: res.data, access_token: 'apps-script' } : null
  } catch {
    session = null
  }
  return session
}

// ---------------- realtime (polling) ----------------
const channels = new Set()
let timer = null
let prev = null
let busy = false

const emit = (table, eventType, payload) =>
  channels.forEach((ch) =>
    ch.handlers.forEach(({ filter, cb }) => {
      if (filter?.table !== table) return
      if (filter.event !== '*' && filter.event !== eventType) return
      cb({ eventType, schema: 'public', table, new: payload.new ?? {}, old: payload.old ?? {} })
    }),
  )

const byId = (list) => new Map(list.map((x) => [x.id, x]))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function diff(a, b) {
  const pa = byId(a.projects), pb = byId(b.projects)
  pb.forEach((p, id) => {
    if (!pa.has(id) || pa.get(id).version !== p.version) emit('projects', 'UPDATE', { new: p })
  })
  pa.forEach((p, id) => { if (!pb.has(id)) emit('projects', 'DELETE', { old: p }) })

  const ma = byId(a.members), mb = byId(b.members)
  mb.forEach((m, id) => {
    if (!ma.has(id)) emit('project_members', 'INSERT', { new: m })
    else if (!same(ma.get(id), m)) emit('project_members', 'UPDATE', { new: m, old: ma.get(id) })
  })
  ma.forEach((m, id) => { if (!mb.has(id)) emit('project_members', 'DELETE', { old: m }) })

  if (!same(a.requests, b.requests)) emit('project_join_requests', 'UPDATE', {})

  const na = byId(a.notifs)
  b.notifs.forEach((n) => { if (!na.has(n.id)) emit('user_notifications', 'INSERT', { new: n }) })
}

async function tick() {
  if (busy || !channels.size || document.visibilityState !== 'visible') return
  busy = true
  try {
    const res = await call({ kind: 'poll' })
    if (res.data) {
      if (prev) diff(prev, res.data)
      prev = res.data
    }
  } catch { /* ลองใหม่รอบหน้า */ } finally {
    busy = false
  }
}

const onVisible = () => { if (document.visibilityState === 'visible') tick() }
const startPoll = () => {
  if (timer) return
  timer = setInterval(tick, POLL_MS)
  document.addEventListener('visibilitychange', onVisible)
  tick()
}
const stopPoll = () => {
  clearInterval(timer)
  timer = null
  prev = null
  document.removeEventListener('visibilitychange', onVisible)
}

export const supabase = {
  from: (table) => new Query(table),

  async rpc(name, args) {
    try {
      const res = await call({ kind: 'rpc', name, args })
      return { data: res.data, error: res.error }
    } catch (e) {
      return { data: null, error: { message: e.message } }
    }
  },

  auth: {
    async getSession() {
      if (!session) await loadSession()
      return { data: { session } }
    },
    onAuthStateChange(cb) {
      authListeners.add(cb)
      return { data: { subscription: { unsubscribe: () => authListeners.delete(cb) } } }
    },
    // ผู้ใช้ล็อกอิน Google ตอนเปิด Web App อยู่แล้ว ปุ่มนี้แค่โหลดเซสชันใหม่
    async signInWithOAuth() {
      await loadSession()
      if (!session) return { error: { message: 'อ่านอีเมลผู้ใช้ไม่ได้ (ตรวจการตั้งค่า Deploy)' } }
      emitAuth('SIGNED_IN')
      return { error: null }
    },
    // ออกจากระบบ Google จริง ๆ ต้องทำที่บัญชี Google; ที่นี่แค่กลับไปหน้าล็อกอินของแอป
    async signOut() {
      session = null
      stopPoll()
      emitAuth('SIGNED_OUT')
      return { error: null }
    },
  },

  channel(name) {
    const ch = {
      name,
      handlers: [],
      on(_type, filter, cb) { ch.handlers.push({ filter, cb }); return ch },
      subscribe(cb) {
        channels.add(ch)
        startPoll()
        setTimeout(() => cb?.('SUBSCRIBED'), 0)
        return ch
      },
    }
    return ch
  },
  removeChannel(ch) {
    channels.delete(ch)
    if (!channels.size) stopPoll()
  },
}

export default supabase