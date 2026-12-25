/**
 * Run monitor — Host half.
 *
 * Serves a read-only snapshot of every live Session, with each task's state
 * derived from its event tail (执行中 / 待回复 / 已完成), so the browser half can
 * render the sidebar monitor without streaming raw session events.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROUTE_PREFIX = '/run-monitor/api'
/** Coalesces bursts of session events into one "something changed" ping. */
const BROADCAST_MS = 250
/** Keeps idle SSE connections from being reclaimed as dead by the browser. */
const HEARTBEAT_MS = 20000
const TAIL_EVENTS = 400
const HEAD_EVENTS = 400
const EDGE_SCAN_LIMIT = 8000
const MAX_TASKS = 200
/** Sessions the browser explicitly pinned (unread markers + followed watchlist), per request. */
const PINNED_LIMIT = 80
/** Heat-map columns: the last 13 whole weeks, Monday-first. */
const STATS_WEEKS = 13
/** Completion days are bucketed by the user's local date, not UTC. */
const STATS_TIMEZONE = 'Asia/Shanghai'
const DAY_MS = 24 * 60 * 60 * 1000
/** Upper bound on sessions scanned for the heat map (newest first). */
const STATS_SESSION_LIMIT = 400
/** How many of a session's most recent turns are folded into the map. */
const STATS_TURNS_PER_SESSION = 100
/** One backfill read may take this long before it is retried later. */
const STATS_BACKFILL_TIMEOUT_MS = 8000
/** Unknown sessions recovered per background round. */
const STATS_BACKFILL_BATCH = 8
/** Attempts before an unreadable log is left out of the heat map. */
const STATS_BACKFILL_TRIES = 3
/** How long a slow Session is skipped before another attempt. */
const STATS_SLOW_RETRY_MS = 60000
/** Plugin-owned durable record of witnessed completions. */
const LEDGER_DIR = join(homedir(), '.dsh', 'run-monitor')
const LEDGER_PATH = join(LEDGER_DIR, 'stats.json')
const LEDGER_SAVE_MS = 1500
const PENDING_TYPE_PATTERN = /(^|\/)(question|approval|ask)(\/|$)/i
const SETTLED_TYPE_PATTERN = /(outcome|answer|answered|result|resolved|decision|reject|accept)$/i

export const inject = ['webServer', 'sessions']

export function apply(ctx) {
  ledgerLoad()
  // Connected browsers the change feed pushes to. The feed carries no payload:
  // it only says "the session log moved", and the client refetches the snapshot.
  const streams = new Set()
  let broadcastTimer = null

  const broadcast = () => {
    if (broadcastTimer !== null) return
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null
      for (const res of streams) writeEvent(res, 'change', {})
    }, BROADCAST_MS)
    if (typeof broadcastTimer.unref === 'function') broadcastTimer.unref()
  }

  ctx.effect(() => {
    const disposers = [
      ctx.on('session/event', broadcast),
      ctx.on('agent/status', broadcast),
      ctx.on('session/created', broadcast),
      ctx.on('session/disposed', broadcast),
      ctx.on('api-session/status', broadcast),
      ctx.on('api-session/added', broadcast),
      ctx.on('api-session/removed', broadcast),
    ]
    return () => {
      if (broadcastTimer !== null) {
        clearTimeout(broadcastTimer)
        broadcastTimer = null
      }
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* the emitter may already be gone */
        }
      }
    }
  }, 'dsh-run-monitor: change feed')

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          const requestUrl = new URL(req.url ?? '/', 'http://dsh.internal')
          const pathname = requestUrl.pathname
          if (req.method !== 'GET') {
            writeJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          if (pathname === `${ROUTE_PREFIX}/stream`) {
            openStream(res, streams)
            return
          }
          if (pathname === `${ROUTE_PREFIX}/stats`) {
            try {
              const snapshot = await statsSnapshot(ctx, true)
              writeJson(res, 200, { ok: true, ...snapshot })
              scheduleBackfill(ctx)
            } catch (error) {
              writeJson(res, 500, { ok: false, error: messageOf(error) })
            }
            return
          }
          if (pathname !== `${ROUTE_PREFIX}/list`) {
            writeJson(res, 404, { ok: false, error: 'unknown method' })
            return
          }
          try {
            const tasks = snapshot(ctx)
            await appendPinnedTasks(ctx, tasks, pinnedIdsOf(requestUrl))
            absorbTasks(tasks)
            writeJson(res, 200, { ok: true, now: Date.now(), tasks })
          } catch (error) {
            writeJson(res, 500, { ok: false, error: messageOf(error) })
          }
        },
      }),
    'dsh-run-monitor: task list route',
  )

  // Recover older history on a slow cadence: the ledger already answers every
  // request, so this only widens coverage and never blocks a response.
  ctx.effect(() => {
    const tick = () => scheduleBackfill(ctx)
    const first = setTimeout(tick, 3000)
    const timer = setInterval(tick, 8000)
    if (typeof first.unref === 'function') first.unref()
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, 'dsh-run-monitor: stats backfill')
}

/**
 * Server-sent events: one ping per coalesced burst of session activity, plus a
 * heartbeat so an idle connection stays open. State still comes from /list, so
 * the stream can drop and reconnect without any snapshot bookkeeping.
 */
function openStream(res, streams) {
  if (typeof res.writeHead !== 'function' || typeof res.write !== 'function') {
    writeJson(res, 500, { ok: false, error: 'stream unsupported' })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write('retry: 2000\n\n')
  streams.add(res)

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n')
    } catch {
      cleanup()
    }
  }, HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  function cleanup() {
    clearInterval(heartbeat)
    streams.delete(res)
    try {
      res.end()
    } catch {
      /* already closed */
    }
  }

  if (typeof res.on === 'function') {
    res.on('close', cleanup)
    res.on('error', cleanup)
  }
  writeEvent(res, 'hello', {})
}

function writeEvent(res, type, payload) {
  try {
    res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`)
  } catch {
    /* the close handler drops the stream */
  }
}

function snapshot(ctx) {
  const sessions = ctx.sessions?.list?.() ?? []
  const titles = ctx.get?.('sessionTitle')
  const groups = workspaceLabels(ctx)
  // A parent whose own turn closed can still be waiting on delegated children.
  const waitingOnChildren = runningChildParents(sessions)
  const tasks = []
  const seen = new Set()
  for (const session of sessions) {
    const id = typeof session?.id === 'string' ? session.id : ''
    if (id === '' || seen.has(id)) continue
    if (session?.header?.origin === 'subagent') continue
    seen.add(id)
    try {
      tasks.push(describeSession(session, titles, groups.get(id), waitingOnChildren.has(id)))
    } catch (error) {
      tasks.push({
        id,
        title: id,
        state: 'unknown',
        group: groups.get(id),
        updatedAt: 0,
        createdAt: 0,
        lastActivity: messageOf(error),
      })
    }
  }
  tasks.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  return tasks.slice(0, MAX_TASKS)
}

/** `?pinned=a,b` — the browser's mark-as-unread set, bounded and sanitized. */
function pinnedIdsOf(url) {
  const raw = url.searchParams.get('pinned') ?? ''
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[A-Za-z0-9_.-]{1,80}$/u.test(id))
    .slice(0, PINNED_LIMIT)
}

/**
 * A completion the user pushed back to unread can be older than this process:
 * the Session may no longer be live, so it is absent from `snapshot`. Rebuild
 * its row from the durable corpus listing (metadata only) instead of dropping
 * the marker silently.
 */
async function appendPinnedTasks(ctx, tasks, ids) {
  if (ids.length === 0) return
  const known = new Set(tasks.map((task) => task.id))
  const missing = ids.filter((id) => !known.has(id))
  if (missing.length === 0) return
  const query = ctx.get?.('sessionQuery')
  if (!query || typeof query.listSessions !== 'function') return

  let records = []
  try {
    const listed = await withTimeout(query.listSessions(), 4000)
    if (listed.ok && Array.isArray(listed.value)) records = listed.value
  } catch {
    return
  }
  const byId = new Map()
  for (const record of records) {
    const id = record?.header?.id
    if (typeof id === 'string') byId.set(id, record)
  }

  const titles = new Map()
  try {
    if (typeof query.readTitleSnapshots === 'function') {
      const read = await withTimeout(query.readTitleSnapshots(missing), 4000)
      if (read.ok && Array.isArray(read.value)) {
        for (const item of read.value) {
          const title = item?.status === 'fulfilled' ? item.value?.title?.title : ''
          if (typeof title === 'string' && title.trim() !== '') titles.set(item.sessionId, title.trim())
        }
      }
    }
  } catch {
    /* titles are optional: the directory label is still a usable row title */
  }

  const groups = workspaceLabels(ctx)
  for (const id of missing) {
    const record = byId.get(id)
    const header = record?.header
    if (header === undefined || header === null) continue
    if (header.origin === 'subagent') continue
    const cwd = typeof header.cwd === 'string' ? header.cwd : ''
    tasks.push({
      id,
      title: titles.get(id) || basename(cwd) || id,
      state: 'completed',
      childRunning: false,
      group: groups.get(id) ?? { label: basename(cwd), path: cwd },
      turn: 0,
      lastActivity: '',
      reason: 'completed',
      createdAt: numberOr(header.createdAt, 0),
      updatedAt: Date.now(),
      finishedAt: 0,
      cwd,
      agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : '',
      pinned: true,
    })
  }
}

/**
 * Subagent sessions are never listed as tasks, but their liveness is what keeps
 * a finished-looking parent in 执行中: the main agent ended its turn and is
 * waiting for the children it delegated to.
 */
function runningChildParents(sessions) {
  const busy = new Set()
  for (const session of sessions) {
    const header = session?.header ?? {}
    if (header.origin !== 'subagent') continue
    const parent = parentIdOf(header)
    if (parent === '' || busy.has(parent)) continue
    if (turnStateOf(session).open) busy.add(parent)
  }
  return busy
}

function parentIdOf(header) {
  const value = header?.parentSession
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.id === 'string') return value.id
  return ''
}

/**
 * Heat-map data: how many conversations finished on each local day.
 *
 * The source is the durable Session log corpus (`sessionQuery`), not the live
 * Session table: a conversation removed from the sidebar, archived, or lost to a
 * restart still has its `turn/end` events on disk, so history does not evaporate.
 * When the corpus is unavailable (older Host), live Sessions are the fallback.
 *
 * A turn that ends twice on the same day counts that conversation once for the
 * day; a conversation that finishes again on another day earns a second mark,
 * because that day's work really happened. Sessions without a readable
 * `turn/end` time are reported as unattributed instead of being dated today.
 */
async function statsSnapshot(ctx) {
  const { dates, today } = statsCalendar()
  ledgerLoad()
  const source = ledger.size > 0 ? 'ledger' : 'empty'
  const { pending, backfilled, failures } = backfillState

  const counts = new Map(dates.map((date) => [date, 0]))
  /** Per day: which conversations already earned today's mark. */
  const daySessions = new Map(dates.map((date) => [date, new Set()]))
  let sessions = 0
  let turns = 0
  let unattributed = 0
  let outOfRange = 0

  for (const [id, times] of ledger) {
    sessions += 1
    for (const finishedAt of times) {
      turns += 1
      if (finishedAt <= 0) {
        unattributed += 1
        continue
      }
      const date = dateKeyOf(finishedAt)
      const marked = daySessions.get(date)
      if (marked === undefined) {
        outOfRange += 1
        continue
      }
      if (marked.has(id)) continue
      marked.add(id)
      counts.set(date, counts.get(date) + 1)
    }
  }

  let total = 0
  for (const count of counts.values()) total += count

  let max = 0
  for (const count of counts.values()) {
    if (count > max) max = count
  }

  return {
    source,
    timeZone: STATS_TIMEZONE,
    weeks: STATS_WEEKS,
    start: dates[0],
    end: dates[dates.length - 1],
    today,
    days: dates.map((date) => ({ date, count: counts.get(date) })),
    total,
    max,
    sessions,
    turns,
    pending,
    backfilled,
    skipped: backfillState.skipped,
    failures,
    outOfRange,
    unattributed,
  }
}

/** Sessions whose log read exceeded the deadline; value = retry-after time. */
const slowSessions = new Map()

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ ok: false })
    }, ms)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: true, value })
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false })
      },
    )
  })
}

/**
 * Durable ledger: sessionId -> every completion instant this plugin witnessed.
 *
 * Derived statistics are worthless if a restart wipes them, and DSH's own log
 * corpus is 600+ MB of compressed history that cannot be scanned per request.
 * So the plugin keeps its own small record: every completion it sees is merged
 * here and flushed to `~/.dsh/run-monitor/stats.json`.
 */
const ledger = new Map()
let ledgerLoaded = false
let ledgerDirty = false
let ledgerTimer = null

function ledgerLoad() {
  if (ledgerLoaded) return
  ledgerLoaded = true
  try {
    const body = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
    const sessions = body !== null && typeof body === 'object' && body.sessions ? body.sessions : {}
    for (const [id, times] of Object.entries(sessions)) {
      if (typeof id !== 'string' || id === '' || !Array.isArray(times)) continue
      const clean = mergeTimes([], times).slice(-STATS_TURNS_PER_SESSION)
      if (clean.length > 0) ledger.set(id, clean)
    }
  } catch {
    // No ledger yet, or an unreadable one: starting empty is correct.
  }
}

function mergeTimes(left, right) {
  const merged = (left ?? []).concat(right ?? []).filter((time) => typeof time === 'number' && time > 0)
  merged.sort((first, second) => first - second)
  const out = []
  for (const time of merged) {
    if (out.length === 0 || out[out.length - 1] !== time) out.push(time)
  }
  return out
}

/** Merges completions into the ledger; returns whether anything changed. */
function ledgerRemember(sessionId, times) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const clean = mergeTimes([], times).slice(-STATS_TURNS_PER_SESSION)
  if (clean.length === 0) return false
  const known = ledger.get(sessionId) ?? []
  const merged = mergeTimes(known, clean).slice(-STATS_TURNS_PER_SESSION)
  if (merged.length === known.length && merged[merged.length - 1] === known[known.length - 1]) return false
  ledger.set(sessionId, merged)
  ledgerDirty = true
  ledgerScheduleSave()
  return true
}

function ledgerScheduleSave() {
  if (ledgerTimer !== null) return
  ledgerTimer = setTimeout(() => {
    ledgerTimer = null
    ledgerSave()
  }, LEDGER_SAVE_MS)
  if (typeof ledgerTimer.unref === 'function') ledgerTimer.unref()
}

function ledgerSave() {
  if (!ledgerDirty) return
  ledgerDirty = false
  try {
    mkdirSync(LEDGER_DIR, { recursive: true })
    const body = { version: 1, updatedAt: Date.now(), sessions: Object.fromEntries(ledger) }
    const temporary = `${LEDGER_PATH}.tmp`
    writeFileSync(temporary, JSON.stringify(body), 'utf8')
    renameSync(temporary, LEDGER_PATH)
  } catch {
    ledgerDirty = true
  }
}

/** Folds every finished task the list already computed into the ledger. */
function absorbTasks(tasks) {
  ledgerLoad()
  for (const task of tasks) {
    if (task === null || typeof task !== 'object' || task.state !== 'completed') continue
    const finishedAt = numberOr(task.finishedAt, 0)
    if (finishedAt > 0) ledgerRemember(task.id, [finishedAt])
  }
}

/** Progress of the background history recovery, reported by /stats. */
const backfillState = { pending: 0, backfilled: 0, failures: 0, skipped: 0, done: false }
/** Attempts per Session, so one unreadable log cannot keep the hint alive. */
const backfillTries = new Map()
const skippedSessions = new Set()
/** Sessions read successfully but holding no completion at all. */
const emptySessions = new Set()
let backfillRunning = false

/**
 * Recovers completions from sessions the ledger has never seen.
 *
 * One session per call, off the request path: the dry stats response comes from
 * the ledger alone, and this slowly widens the coverage in the background. A
 * session whose log is too slow is skipped for a minute instead of being retried
 * in a tight loop.
 */
function scheduleBackfill(ctx) {
  if (backfillRunning || backfillState.done) return
  backfillRunning = true
  setTimeout(() => {
    void backfillStep(ctx)
      .catch(() => {
        backfillState.failures += 1
      })
      .finally(() => {
        backfillRunning = false
      })
  }, 0)
}

async function backfillStep(ctx) {
  const query = ctx.get?.('sessionQuery')
  if (query === undefined || query === null || typeof query.listSessions !== 'function') {
    backfillState.done = true
    return
  }
  const records = await corpusRecords(query).catch(() => [])
  const unknown = records
    .filter((record) => record?.header?.origin !== 'subagent')
    .filter((record) => typeof record?.header?.id === 'string' && !ledger.has(record.header.id))
    // A session whose log cannot be read in time is dropped after a few tries,
    // otherwise the "still reading" hint would stay up forever.
    .filter((record) => !skippedSessions.has(record.header.id))
    // Readable but without a single completion — nothing to record, nothing to retry.
    .filter((record) => !emptySessions.has(record.header.id))
    .sort((left, right) => numberOr(right.header?.createdAt, 0) - numberOr(left.header?.createdAt, 0))
    .slice(0, STATS_SESSION_LIMIT)
  backfillState.pending = unknown.length
  backfillState.skipped = skippedSessions.size
  if (unknown.length === 0) {
    backfillState.done = true
    return
  }
  const batch = unknown
    .filter((item) => {
      const retryAt = slowSessions.get(item.header.id)
      return retryAt === undefined || Date.now() >= retryAt
    })
    .slice(0, STATS_BACKFILL_BATCH)
  await Promise.all(
    batch.map(async (record) => {
      const id = record.header.id
      try {
        let times = []
        if (record.live === true) {
          const session = ctx.sessions?.get?.(id)
          times = session !== undefined ? endingsFromSession(session) : []
        } else {
          const read = await withTimeout(readEndings(query, id), STATS_BACKFILL_TIMEOUT_MS)
          if (!read.ok) {
            const tries = (backfillTries.get(id) ?? 0) + 1
            backfillTries.set(id, tries)
            if (tries >= STATS_BACKFILL_TRIES) skippedSessions.add(id)
            else slowSessions.set(id, Date.now() + STATS_SLOW_RETRY_MS)
            return
          }
          times = read.value
        }
        if (ledgerRemember(id, times)) {
          backfillState.backfilled += 1
          backfillState.pending = Math.max(0, backfillState.pending - 1)
        } else if (times.length === 0) {
          emptySessions.add(id)
          backfillState.pending = Math.max(0, backfillState.pending - 1)
        }
      } catch {
        backfillState.failures += 1
      }
    }),
  )
}

/**
 * `listEvents` is the cheap read: it returns type/time/seq records instead of
 * semantic documents with their full text, which makes scanning a long log
 * affordable. `filterEvents` stays as a fallback for Hosts without it.
 */
async function readEndings(query, sessionId) {
  let events = []
  if (query !== undefined && query !== null && typeof query.listEvents === 'function') {
    events = (await query.listEvents(sessionId)) ?? []
  } else if (query !== undefined && query !== null && typeof query.filterEvents === 'function') {
    events = (await query.filterEvents(sessionId, [{ kind: 'type', values: ['turn/end'] }])) ?? []
  }
  return events
    .filter((event) => event?.type === 'turn/end')
    .map((event) => numberOr(event?.time, 0))
    .filter((time) => time > 0)
    .slice(-STATS_TURNS_PER_SESSION)
}

/** Every completion of a live Session, straight from its in-memory log. */
function endingsFromSession(session) {
  let events = []
  try {
    events = session.snapshotEvents()
  } catch {
    return []
  }
  return events
    .filter((event) => event?.type === 'turn/end')
    .map((event) => numberOr(event?.time, 0))
    .filter((time) => time > 0)
    .slice(-STATS_TURNS_PER_SESSION)
}

/** The corpus listing changes slowly; reuse it across budgeted rounds. */
let corpusCache = { at: 0, records: [] }
const CORPUS_TTL_MS = 60000

async function corpusRecords(query) {
  if (Date.now() - corpusCache.at < CORPUS_TTL_MS && corpusCache.records.length > 0) return corpusCache.records
  const records = (await query.listSessions()) ?? []
  corpusCache = { at: Date.now(), records }
  return records
}

/**
 * The calendar the heat map draws: whole Monday-first weeks, ending with the
 * week that contains today. Days after today stay in the payload (so the grid
 * is rectangular) and the browser marks them as future.
 */
function statsCalendar() {
  const today = dateKeyOf(Date.now())
  const todayMs = civilMs(today)
  const weekday = new Date(todayMs).getUTCDay()
  const mondayOffset = (weekday + 6) % 7
  const startMs = todayMs - (mondayOffset + (STATS_WEEKS - 1) * 7) * DAY_MS
  const dates = []
  for (let index = 0; index < STATS_WEEKS * 7; index += 1) dates.push(civilKey(startMs + index * DAY_MS))
  return { dates, today }
}

/** Local date (Asia/Shanghai) of an instant, as YYYY-MM-DD. */
function dateKeyOf(timestamp) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: STATS_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(timestamp))
    const values = {}
    for (const part of parts) {
      if (part.type !== 'literal') values[part.type] = part.value
    }
    if (values.year && values.month && values.day) return `${values.year}-${values.month}-${values.day}`
  } catch {
    /* no ICU time-zone data: fall through to the fixed offset below */
  }
  // Asia/Shanghai has no daylight saving, so +08:00 is exact.
  return civilKey(timestamp + 8 * 60 * 60 * 1000)
}

function civilMs(date) {
  return Date.parse(`${date}T00:00:00.000Z`)
}

function civilKey(milliseconds) {
  return new Date(milliseconds).toISOString().slice(0, 10)
}

/**
 * Maps every session to the workspace (directory) that owns it, so the browser
 * half can label each task with the directory it came from.
 */
function workspaceLabels(ctx) {
  const map = new Map()
  let workspaces = []
  try {
    workspaces = ctx.get?.('workspaceRegistry')?.list?.() ?? []
  } catch {
    workspaces = []
  }
  for (const workspace of workspaces) {
    const label = workspaceLabel(workspace)
    for (const sessionId of workspace?.sessionIds ?? []) {
      if (typeof sessionId === 'string' && !map.has(sessionId)) map.set(sessionId, label)
    }
  }
  return map
}

function workspaceLabel(workspace) {
  if (typeof workspace?.title === 'string' && workspace.title.trim() !== '') {
    return { label: clip(workspace.title.trim(), 24), path: typeof workspace.path === 'string' ? workspace.path : '' }
  }
  const path = typeof workspace?.path === 'string' ? workspace.path : ''
  return { label: basename(path), path }
}

function basename(path) {
  const parts = path.split(/[\\/]/u).filter((part) => part !== '')
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

function describeSession(session, titles, group, childRunning) {
  const header = session?.header ?? {}
  const events = tailEvents(session)
  const last = events.length > 0 ? events[events.length - 1] : undefined
  const turn = turnStateOf(session)
  const pending = turn.open ? pendingOf(events) : null
  const finished = turn.open ? undefined : turn.end

  let state = 'idle'
  if (turn.open) state = pending === null ? 'running' : 'awaiting'
  else if (finished !== undefined) state = childRunning ? 'running' : 'completed'

  return {
    id: session.id,
    title: titleOf(session, events, titles),
    state,
    childRunning: childRunning === true,
    group: group ?? { label: basename(typeof header.cwd === 'string' ? header.cwd : ''), path: typeof header.cwd === 'string' ? header.cwd : '' },
    turn: typeof last?.data?.turn === 'number' ? last.data.turn : 0,
    pending: pending === null ? undefined : pending,
    lastActivity: last === undefined ? '' : activityOf(last),
    reason: finished === undefined ? undefined : reasonOf(finished),
    createdAt: numberOr(header.createdAt, 0),
    updatedAt: timeOf(last) || numberOr(header.createdAt, 0),
    finishedAt: finished === undefined ? 0 : timeOf(finished),
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : '',
  }
}

function tailEvents(session) {
  if (typeof session?.snapshotEvents !== 'function') return []
  const total = numberOr(session.seq, 0)
  const from = Math.max(0, total - TAIL_EVENTS)
  try {
    return Array.from(session.snapshotEvents(from, total))
  } catch {
    return []
  }
}

function headEvents(session) {
  if (typeof session?.snapshotEvents !== 'function') return []
  const total = numberOr(session.seq, 0)
  try {
    return Array.from(session.snapshotEvents(0, Math.min(total, HEAD_EVENTS)))
  } catch {
    return []
  }
}

/**
 * Walks backwards from the newest event to the nearest turn edge, widening the
 * window when a long turn (many steps) pushes its `turn/start` out of the tail.
 */
function turnStateOf(session) {
  if (typeof session?.snapshotEvents !== 'function') return { open: false, end: undefined }
  const total = numberOr(session.seq, 0)
  let span = TAIL_EVENTS
  for (;;) {
    const from = Math.max(0, total - span)
    let events = []
    try {
      events = Array.from(session.snapshotEvents(from, total))
    } catch {
      return { open: false, end: undefined }
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const type = events[index]?.type
      if (type === 'turn/end') return { open: false, end: events[index] }
      if (type === 'turn/start') return { open: true, end: undefined }
    }
    if (from === 0 || span >= EDGE_SCAN_LIMIT) return { open: false, end: undefined }
    span = Math.min(span * 4, EDGE_SCAN_LIMIT)
  }
}

function pendingOf(events) {
  for (let index = events.length - 1; index >= 0 && index >= events.length - 8; index -= 1) {
    const event = events[index]
    const type = typeof event?.type === 'string' ? event.type : ''
    const data = event?.data ?? {}
    if (type === 'tool/result' || type === 'turn/end') return null
    if (type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : ''
      if (isAskTool(name)) return { kind: 'question', tool: name, question: questionOf(data.arguments) }
      continue
    }
    if (PENDING_TYPE_PATTERN.test(type) && !SETTLED_TYPE_PATTERN.test(type)) {
      return { kind: 'approval', tool: type, question: questionOf(data) }
    }
  }
  return null
}

function isAskTool(name) {
  return /ask_user|askuser|ask-user|ask_user_question|user_question|confirm|approval/iu.test(name)
}

function questionOf(input) {
  const value = typeof input === 'string' ? parseJson(input) : input
  if (typeof value === 'string') return clip(value, 160)
  if (value === null || typeof value !== 'object') return ''
  const questions = Array.isArray(value.questions) ? value.questions : undefined
  if (questions !== undefined && questions.length > 0) {
    const first = questions[0]
    const text = typeof first?.question === 'string' ? first.question : typeof first?.header === 'string' ? first.header : ''
    if (text !== '') return clip(text, 160)
  }
  for (const key of ['question', 'prompt', 'summary', 'title', 'reason', 'description', 'detail']) {
    if (typeof value[key] === 'string' && value[key].trim() !== '') return clip(value[key].trim(), 160)
  }
  return ''
}

function activityOf(event) {
  const type = typeof event?.type === 'string' ? event.type : ''
  const data = event?.data ?? {}
  if (type === 'tool/call' && typeof data.name === 'string') return data.name
  if (type === 'assistant/message') return 'assistant/message'
  return type
}

function reasonOf(event) {
  const reason = event?.data?.reason
  if (typeof reason === 'string') return reason
  if (reason !== null && typeof reason === 'object' && typeof reason.kind === 'string') return reason.kind
  return 'completed'
}

function titleOf(session, events, titles) {
  try {
    const snap = titles?.get?.(session)
    if (snap !== undefined && snap !== null && typeof snap.title === 'string' && snap.title.trim() !== '') {
      return snap.title.trim()
    }
  } catch {
    /* title service is optional */
  }
  const firstUser = events.find((event) => event?.type === 'user/message')
  let text = messageText(firstUser?.data?.message)
  if (text === '') {
    const headUser = headEvents(session).find((event) => event?.type === 'user/message')
    text = messageText(headUser?.data?.message)
  }
  if (text !== '') return clip(text, 80)
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') {
    const parts = cwd.split(/[\\/]/u).filter((part) => part !== '')
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return session.id
}

function messageText(message) {
  if (message === null || message === undefined) return ''
  if (typeof message === 'string') return message.replace(/\s+/gu, ' ').trim()
  const content = message.content
  if (typeof content === 'string') return content.replace(/\s+/gu, ' ').trim()
  if (Array.isArray(content)) {
    const parts = []
    for (const block of content) {
      if (block !== null && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join(' ').replace(/\s+/gu, ' ').trim()
  }
  if (typeof message.text === 'string') return message.text.replace(/\s+/gu, ' ').trim()
  return ''
}

function timeOf(event) {
  const value = event?.time
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clip(text, limit) {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body)
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
  }
  res.end(text)
}
