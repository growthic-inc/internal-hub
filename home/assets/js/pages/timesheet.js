/* ============================================================
   TIMESHEET — Phase 10 Redesign
   Calendar week view + per-day submission + entity support
   Tabs: My Timesheet · Team's Timesheet (managers) · Insights
   ============================================================ */

const Timesheet = (() => {

  /* ── State ──────────────────────────────────────────────── */
  let _user              = null
  let _entries           = []
  let _clients           = []
  let _internalProjects  = []   // active internal projects with their work areas
  let _directReports     = []   // employees whose manager_id === _user.id
  let _isManager         = false
  let _insightsTeam      = []   // reporting subtree — drives Team's Insights
  let _subordinateIds    = new Set() // employees actually in this user's reporting chain — used to gate approve/reject actions
  let _myLeaves          = []   // user's approved leave requests
  let _myWfhs            = []   // user's approved WFH requests
  let _myClientVisits    = []   // user's approved client visits
  let _teamPersonLeaves  = []   // selected team member's approved leaves
  let _teamPersonWfhs    = []   // selected team member's approved WFHs
  let _teamPersonClientVisits = [] // selected team member's approved client visits
  let _holidays          = []   // company_holidays dates (YYYY-MM-DD strings)
  // Missed days navigation
  let _missedNavMonth    = null // Date: first day of displayed missed-days month (My Timesheet)
  let _missedTeamMonth   = null // Date: first day of displayed missed-days month (Team person view)
  let _weekStart         = null
  let _activeTab         = 'mine'
  let _p                 = null
  let _sideChart         = null   // Chart.js donut
  // Team tab
  let _teamEntries       = []
  let _teamWeek          = null
  let _teamEmpId         = ''
  // Team drill-down state
  let _teamView          = 'list'       // 'list' | 'person'
  let _teamSelEmpObj     = null         // selected employee object
  let _teamPersonTab     = 'week'       // 'week' | 'history' | 'monthly'
  let _teamPersonWeek    = null         // Date (Monday) for person week view
  let _teamPersonEntries = []           // entries for person drill-down
  let _teamSelectedIds   = new Set()    // entry ids checked for bulk approve/reject (All Submissions view)
  // Insights tab
  let _insightsCharts    = []
  let _insightsPersonMonth = null   // Date: first day of selected month for person insights
  let _personInsightsChart = null   // Chart.js donut for person insights tab

  /* ── Constants ──────────────────────────────────────────── */
  const CHART_COLORS = [
    '#0F4799','#1D9E75','#45BBF0','#F59E0B',
    '#8B5CF6','#EF4444','#EC4899','#14B8A6',
  ]

  const STATUS = {
    draft:     { label:'Draft',      cls:'badge--muted'   },
    submitted: { label:'In Review',  cls:'badge--warning' },
    approved:  { label:'Approved',   cls:'badge--success' },
    rejected:  { label:'Rejected',   cls:'badge--danger'  },
  }

  /* ── render ─────────────────────────────────────────────── */
  function render(user) {
    const tabs = [
      { id: 'mine',     label: 'My Timesheet'      },
      { id: 'team',     label: "Team's Timesheet"   },
      { id: 'insights', label: 'Insights'            },
    ]

    return `
      <div class="page-inner">
        <div class="page-toolbar">
          <div class="tabs" id="ts-tabs">
            ${tabs.map((t,i) => `
              <button class="tab-btn${i===0?' tab-btn--active':''}" data-tab="${t.id}">${t.label}</button>
            `).join('')}
          </div>
          <div id="ts-toolbar-actions"></div>
        </div>
        <div id="ts-content" class="mt-4"></div>
      </div>
    `
  }

  /* ── init ───────────────────────────────────────────────── */
  async function init(user) {
    _user      = user
    _p         = {
      can_create:  App.hasAccess('timesheet', 'log_entry',          'can_upload'),
      can_edit:    App.hasAccess('timesheet', 'submit_timesheet',   'can_upload'),
      can_approve: user.role === 'admin' || App.hasAccess('timesheet', 'approve_timesheets', 'can_approve'),
    }
    _weekStart = _getMondayOf(new Date())
    _teamWeek  = _getMondayOf(new Date())
    _activeTab = 'mine'

    // Consume any deep-link tab request (e.g. from home page "Review" button)
    const _requestedTab = sessionStorage.getItem('timesheet:tab') || null
    if (_requestedTab) sessionStorage.removeItem('timesheet:tab')

    const year = new Date().getFullYear()
    const [{ data: clients }, { data: internalProjects }, leaveData, { data: holidaysData }] = await Promise.all([
      API.getClients(false),
      API.getInternalProjects(),
      API.getApprovedLeaveForEmployee(_user.id),
      API.getCompanyHolidays(year),
    ])
    _clients          = clients || []
    _internalProjects = (internalProjects || []).filter(p => p.status === 'active')
    _myLeaves         = leaveData.leaves
    _myWfhs           = leaveData.wfhs
    _myClientVisits   = leaveData.clientVisits || []
    _holidays         = (holidaysData || []).map(h => h.date)

    // HR (can_approve) sees all active employees; managers see their reporting subtree.
    // Note: seeing an employee's timesheet and being allowed to approve it are separate —
    // approval rights are always scoped to the real reporting chain (or super_admin).
    const { data: subs } = await API.getAllSubordinates(_user.id)
    _subordinateIds = new Set((subs || []).map(e => e.id))
    if (_p.can_approve) {
      const { data: allEmps } = await API.getEmployees()
      _directReports = allEmps || []
    } else {
      _directReports = subs || []
    }
    _isManager = _directReports.length > 0
    // Insights: managers (anyone with a reporting subtree) get Team's Insights listing that team;
    // approvers without a team do not.
    // Super admins, and anyone granted "View Team's Insights" in Access Control, see every active employee.
    if (_user.role === 'super_admin' || App.hasAccess('timesheet', 'view_team_insights', 'view_only')) {
      const { data: everyone } = await API.getEmployees()
      _insightsTeam = (everyone || []).filter(e => e.id !== _user.id && e.status !== 'inactive')
    } else {
      _insightsTeam = (subs || []).filter(e => e.status !== 'inactive')
    }

    // Hide the Team tab if the user is neither an approver nor a reporting manager
    if (!_p.can_approve && !_isManager) {
      document.querySelector('#ts-tabs .tab-btn[data-tab="team"]')?.remove()
    }

    _bindTabs()

    // If a valid tab was requested (e.g. "team" from home Review button) and
    // the user has the right permissions, navigate there instead of "mine"
    if (_requestedTab === 'team' && (_p.can_approve || _isManager)) {
      _activeTab = 'team'
      document.querySelectorAll('#ts-tabs .tab-btn').forEach(btn => {
        btn.classList.toggle('tab-btn--active', btn.dataset.tab === 'team')
      })
      _loadTab('team')
    } else {
      _loadTab('mine')
    }
  }

  // Approve/Reject rights: super_admin can act on anyone but themselves.
  // admin has that same broad reach, minus super_admin's own timesheet
  // (People & Culture handles that one instead — see below). Everyone
  // else is scoped to their real reporting chain.
  function _canApproveEmployee(employeeId) {
    if (employeeId === _user.id) return false
    if (_user.role === 'super_admin') return true
    if (_subordinateIds.has(employeeId)) return true
    // _directReports is every employee when can_approve is true (see init),
    // so this lookup works for admins even outside their own reporting line.
    const target = _directReports.find(e => e.id === employeeId)
    if (_user.role === 'admin' && target?.role !== 'super_admin') return true
    // super_admin has no manager, so their own timesheet can't route
    // through the normal chain — HR approves it instead, same idea as
    // leave/WFH falling back to the HR queue when there's no manager.
    if (_user.department === 'people_culture' && target?.role === 'super_admin') return true
    return false
  }

  /* ── Tab management ─────────────────────────────────────── */
  function _bindTabs() {
    document.querySelectorAll('#ts-tabs .tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#ts-tabs .tab-btn').forEach(b => b.classList.remove('tab-btn--active'))
        btn.classList.add('tab-btn--active')
        _activeTab = btn.dataset.tab
        _loadTab(_activeTab)
      })
    })
  }

  function _loadTab(tab) {
    const toolbar = document.getElementById('ts-toolbar-actions')
    if (toolbar) toolbar.innerHTML = ''
    if (_sideChart) { _sideChart.destroy(); _sideChart = null }
    // Destroy any insights charts
    _insightsCharts.forEach(c => { try { c.destroy() } catch(_) {} })
    _insightsCharts = []
    if (_personInsightsChart) { try { _personInsightsChart.destroy() } catch(_) {} _personInsightsChart = null }
    switch (tab) {
      case 'mine':     return _loadMineTab()
      case 'team':     return _loadTeamTab()
      case 'insights': return _loadInsightsTab()
    }
  }

  /* ══════════════════════════════════════════════════════════
     MY TIMESHEET TAB
  ══════════════════════════════════════════════════════════ */
  function _loadMineTab() {
    const toolbar = document.getElementById('ts-toolbar-actions')
    if (toolbar) {
      toolbar.innerHTML = `
        <div style="display:flex;align-items:center;gap:6px;">
          <button class="btn btn--ghost btn--sm" id="ts-prev" title="Previous week">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <span id="ts-week-label" style="font-size:13px;font-weight:600;min-width:180px;text-align:center;">—</span>
          <button class="btn btn--ghost btn--sm" id="ts-next" title="Next week">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
      `
      document.getElementById('ts-prev').addEventListener('click', () => {
        _weekStart.setDate(_weekStart.getDate() - 7); _loadWeek()
      })
      document.getElementById('ts-next').addEventListener('click', () => {
        _weekStart.setDate(_weekStart.getDate() + 7); _loadWeek()
      })
    }
    _loadWeek()
  }

  async function _loadWeek() {
    const label = document.getElementById('ts-week-label')
    if (label) label.textContent = _weekLabel(_weekStart)

    // Disable the "Next" button when already on the current week
    const nextBtn = document.getElementById('ts-next')
    if (nextBtn) {
      const onCurrentWeek = _toISO(_weekStart) >= _toISO(_getMondayOf(new Date()))
      nextBtn.disabled = onCurrentWeek
      nextBtn.style.opacity = onCurrentWeek ? '0.35' : ''
      nextBtn.style.cursor  = onCurrentWeek ? 'not-allowed' : ''
    }

    const content = document.getElementById('ts-content')
    if (content) content.innerHTML = '<p class="loading-text">Loading…</p>'

    const { data, error } = await API.getTimesheetEntries(_user.id, _toISO(_weekStart), _toISO(_weekEnd(_weekStart)))
    if (error) { Utils.showToast('Failed to load timesheet.', 'error'); return }
    _entries = data || []
    _renderWeek()
  }

  function _renderWeek() {
    const content = document.getElementById('ts-content')
    if (!content) return

    const days = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(_weekStart)
      d.setDate(d.getDate() + i)
      return d
    })

    // Build sidebar data — group by entity name, fall back to project name
    const clientHours = {}
    _entries.forEach(e => {
      const name = e.work_type === 'internal'
        ? (e.internal_entity?.entity_name || e.internal_project?.name || 'Internal')
        : (e.entity?.entity_name || e.clients?.client_name || 'Unknown')
      clientHours[name] = (clientHours[name] || 0) + parseFloat(e.hours || 0)
    })
    const totalHours = Object.values(clientHours).reduce((s, h) => s + h, 0)

    // Pending: past weekdays with unsent drafts
    const today = _toISO(new Date())
    const pending = days.filter(d => {
      const iso = _toISO(d)
      if (iso >= today) return false
      return _entries.some(e => e.date === iso && e.status === 'draft')
    })

    content.innerHTML = `
      <div class="ts-layout">
        <div class="ts-day-grid">
          ${days.map(d => _renderDayCol(d)).join('')}
        </div>
        <div class="ts-sidebar">
          ${_renderSidebar(totalHours, clientHours, days, pending)}
        </div>
      </div>
    `

    // Bind interactions
    content.querySelectorAll('.ts-add-btn').forEach(btn =>
      btn.addEventListener('click', () => _openEntryModal(btn.dataset.date))
    )
    content.querySelectorAll('.ts-submit-day').forEach(btn =>
      btn.addEventListener('click', () => _submitDay(btn.dataset.date))
    )
    content.querySelectorAll('.ts-edit-entry').forEach(btn =>
      btn.addEventListener('click', () => {
        const entry = _entries.find(e => e.id === btn.dataset.id)
        if (entry) _openEntryModal(entry.date, entry)
      })
    )
    content.querySelectorAll('.ts-delete-entry').forEach(btn =>
      btn.addEventListener('click', () => _deleteEntry(btn.dataset.id))
    )

    _initSidebarChart(clientHours)
    _loadMissedSection()
  }

  /* ── Day column ─────────────────────────────────────────── */
  /* ── Leave / WFH helpers ────────────────────────────────── */
  // ── Leave helpers ────────────────────────────────────────────
  function _getLeave(iso, leaves) {
    return leaves.find(l => iso >= l.start_date && iso <= l.end_date) || null
  }
  function _isLeaveDay(iso, leaves)     { return !!_getLeave(iso, leaves) }
  // Full-day leave = blocks the entire day; no timesheet entry allowed
  function _isFullLeaveDay(iso, leaves) {
    const l = _getLeave(iso, leaves); return !!l && !l.is_half_day
  }
  // Half-day leave = partial; timesheet entry still allowed for the other half
  function _isHalfLeaveDay(iso, leaves) {
    const l = _getLeave(iso, leaves); return !!l && !!l.is_half_day
  }
  function _isWfhDay(iso, wfhs) {
    return wfhs.some(w => iso >= w.start_date && iso <= w.end_date)
  }

  // Expected hours for a date range at the standard 9h workday (10am-7pm),
  // used by both My Insights and Person Insights so the two can't drift
  // apart again. Saturday is a working day — only Sunday is off. Company
  // holidays and approved full-day leave are excluded entirely; a half-day
  // leave still expects half a day (4.5h). Never counts a day after today —
  // nothing is "expected" yet for a day that hasn't happened.
  function _expectedHoursInRange(fromDate, toDate, leaves) {
    const today = new Date()
    let hours = 0, workingDays = 0
    const cur = new Date(fromDate)
    while (cur <= toDate && cur <= today) {
      const iso = _toISO(cur)
      if (cur.getDay() !== 0 && !_isHoliday(iso)) {
        if (!_isFullLeaveDay(iso, leaves)) {
          workingDays++
          hours += _isHalfLeaveDay(iso, leaves) ? 4.5 : 9
        }
      }
      cur.setDate(cur.getDate() + 1)
    }
    return { hours, workingDays }
  }

  // Leave inside [fromISO, toISO], for the "Leave Taken" cards in Insights.
  //  • Only days up to today count — leave booked for next week hasn't been taken yet.
  //  • Approved = taken. Pending is tallied separately and never added to the total.
  //  • Days follow the leave policy (same as the Leave Tracker balance): every calendar
  //    day inside a leave counts, weekends/holidays in between included; a half day is 0.5.
  function _leaveInRange(leaves, fromISO, toISO) {
    const todayISO = _toISO(new Date())
    const capISO   = toISO < todayISO ? toISO : todayISO
    const out = { days: 0, byType: {}, pendingDays: 0, pendingCount: 0, items: [] }
    ;(leaves || []).forEach(l => {
      if (l.status !== 'approved' && l.status !== 'pending') return
      const s = l.start_date > fromISO ? l.start_date : fromISO
      const e = l.end_date   < capISO  ? l.end_date   : capISO
      if (s > e) return
      const n    = l.is_half_day ? 0.5 : Math.round((new Date(e + 'T00:00:00') - new Date(s + 'T00:00:00')) / 86400000) + 1
      const type = l.leave_types?.name || 'Leave'
      if (l.status === 'approved') { out.days += n; out.byType[type] = (out.byType[type] || 0) + n }
      else                         { out.pendingDays += n; out.pendingCount++ }
      out.items.push({ type, from: s, to: e, days: n, status: l.status })
    })
    return out
  }
  function _fmtLeaveDays(n) { return Number.isInteger(n) ? String(n) : n.toFixed(1) }
  const _LEAVE_CARD_TIP = 'Approved leave up to today within the period. Every calendar day inside a leave counts (weekends and holidays in between too), the same way the Leave Tracker deducts balance; a half day counts as 0.5. Pending requests are shown separately and are not counted as taken.'

  // ExcelJS is only needed when a super admin exports, so it is fetched on demand
  // (≈1 MB) instead of being loaded with the page for everyone.
  let _excelJsPromise = null
  function _loadExcelJS() {
    if (window.ExcelJS) return Promise.resolve(window.ExcelJS)
    if (!_excelJsPromise) {
      _excelJsPromise = new Promise((resolve, reject) => {
        const el = document.createElement('script')
        el.src = 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js'
        el.onload  = () => window.ExcelJS ? resolve(window.ExcelJS) : reject(new Error('The Excel library did not start.'))
        el.onerror = () => { _excelJsPromise = null; reject(new Error('Could not load the Excel library. Check your connection and try again.')) }
        document.head.appendChild(el)
      })
    }
    return _excelJsPromise
  }
  function _downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob)
    const a   = document.createElement('a')
    a.href = url; a.download = filename
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1500)
  }

  /* ── Team Insights → branded Excel workbook ──────────────────────────
     Pure builder: takes the snapshot of what the screen shows (x) plus a few
     context values and returns an ExcelJS workbook. No DOM or closure access, so
     it can be exercised on its own. ExcelJS is used (not SheetJS) because the
     free SheetJS build can't write fills, frozen rows, conditional formats or
     print setup. */
  function _buildTeamExportWorkbook(ExcelJS, x, ctx) {
    const BRAND = 'FF0F4799', BRAND_LIGHT = 'FFEEF2FF'
    const AMBER_BG = 'FFFEF3C7', AMBER_FG = 'FF92400E'
    const RED_BG = 'FFFEE2E2', RED_FG = 'FF991B1B'
    const GREEN_BG = 'FFDCFCE7', GREEN_FG = 'FF166534'
    const GREY_BG = 'FFF1F5F9', GREY_FG = 'FF475569'
    const HRS = '0.0', PCT = '0.0%', DATEF = 'dd mmm yyyy', MONF = 'mmm yyyy'
    const ON_TRACK = 0.85, CRITICAL = 0.60, FULL_DAY = 9
    const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

    const utc      = iso => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)))
    const addD     = (iso, n) => { const d = utc(iso); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
    const dowOf    = iso => DOW[utc(iso).getUTCDay()]
    const num      = n => Math.round(n * 100) / 100
    const cap      = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : ''
    const deptName = s => {
      if (!s) return 'No department'
      const label = ctx.deptLabel ? ctx.deptLabel(s) : s     // the app's own department names (e.g. "People & Culture")
      return label && label !== s ? label : s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
    }
    const F        = o => ({ name: 'Calibri', size: 11, ...o })
    const fill     = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } })
    const cfFill   = argb => ({ type: 'pattern', pattern: 'solid', bgColor: { argb } })
    const esc      = s => String(s).replace(/"/g, '""')
    const longDate = iso => `${+iso.slice(8, 10)} ${MON[+iso.slice(5, 7) - 1]} ${iso.slice(0, 4)}`
    const colL     = n => { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26) } return s }
    const sum      = (arr, f) => arr.reduce((s, a) => s + f(a), 0)
    const statusOf = util => util >= ON_TRACK ? 'On track' : util >= CRITICAL ? 'Behind' : 'Critical'

    const cutoffISO = addD(ctx.todayISO, -ctx.lockDays)
    const endISO    = x.toISO < ctx.todayISO ? x.toISO : ctx.todayISO

    // Expected hours on the screen's basis: 9h per non-Sunday, non-holiday day, from
    // the joining date up to today. Leave is NOT subtracted here (same as the screen).
    const expectedFor = (dr, fromISO, toISO) => {
      const start = dr.joining_date && dr.joining_date > fromISO ? dr.joining_date : fromISO
      const end   = toISO < ctx.todayISO ? toISO : ctx.todayISO
      let n = 0
      for (let d = start; d <= end; d = addD(d, 1)) if (utc(d).getUTCDay() !== 0 && !ctx.isHoliday(d)) n++
      return n * FULL_DAY
    }

    // ── Per member: daily rows + the numbers derived from them ───────────
    const mem = x.memberStats.map(m => {
      const dr = m.dr
      const byDate = {}
      ;(x.entriesByMember[dr.id] || []).forEach(e => {
        const b = byDate[e.date] || (byDate[e.date] = { sub: 0, app: 0, draft: 0, rej: 0 })
        const h = parseFloat(e.hours || 0)
        if (e.status === 'submitted') b.sub += h
        else if (e.status === 'approved') b.app += h
        else if (e.status === 'draft') b.draft += h
        else if (e.status === 'rejected') b.rej += h
      })

      const lv = x.leave.byMember[dr.id] || { items: [], days: 0, pendingCount: 0, byType: {} }
      const leaveFull = {}, leaveHalf = {}, leavePend = {}
      lv.items.forEach(i => {
        if (i.days === 0.5) { (i.status === 'approved' ? leaveHalf : leavePend)[i.from] = i.type; return }
        for (let d = i.from; d <= i.to; d = addD(d, 1)) (i.status === 'approved' ? leaveFull : leavePend)[d] = i.type
      })

      const start = dr.joining_date && dr.joining_date > x.fromISO ? dr.joining_date : x.fromISO
      const rows = []
      for (let d = start; d <= endISO; d = addD(d, 1)) {
        const sunday   = utc(d).getUTCDay() === 0
        const b        = byDate[d] || { sub: 0, app: 0, draft: 0, rej: 0 }
        const reported = b.sub + b.app                            // anything the employee submitted or had approved
        if (sunday && reported === 0) continue                    // Sundays are not working days; only listed if hours were logged
        const holiday  = ctx.isHoliday(d)
        const expected = (holiday || sunday) ? 0 : FULL_DAY
        const notes = []
        let status
        if (sunday)                 { status = 'Weekend'; notes.push('Hours logged on a Sunday') }
        else if (holiday)           { status = 'Holiday'; if (reported > 0) notes.push('Hours logged on a holiday') }
        else if (leaveFull[d])      {
          status = 'Leave'; notes.push(leaveFull[d])
          if (reported > 0) notes.push('hours also logged')
        }
        else if (reported >= FULL_DAY) status = 'Filled'
        else if (reported > 0)         status = 'Short'
        else                           status = d <= cutoffISO ? 'Unfilled' : 'Open'
        if (leaveHalf[d])           notes.push(`Half-day leave (${leaveHalf[d]})`)
        if (leavePend[d])           notes.push('Leave pending approval')
        if (b.draft > 0 && reported === 0) notes.push(`Draft only (${num(b.draft)}h), not submitted`)
        if (b.rej > 0)              notes.push(`Rejected entry (${num(b.rej)}h)`)
        if (status === 'Open')      notes.push(`Within the last ${ctx.lockDays} days — not counted as unfilled yet`)
        rows.push({ iso: d, sub: b.sub, app: b.app, expected, status, note: notes.join(' · ') })
      }

      const expectedExLeave = sum(rows, r => r.status === 'Leave' ? 0 : (leaveHalf[r.iso] && r.expected ? r.expected - FULL_DAY / 2 : r.expected))
      const logged     = m.logged
      const approved   = sum(Object.values(byDate), b => b.app)
      const pending    = sum(Object.values(byDate), b => b.sub)
      return {
        dr, name: dr.name || 'Unknown', dept: deptName(dr.department), logged, expected: m.expected,
        util: m.expected > 0 ? logged / m.expected : 0, wdCount: m.wdCount, unfilled: m.unfilled, unfilledDates: m.unfilledDates,
        shortDays: rows.filter(r => r.status === 'Short').length,
        loggedDays: rows.filter(r => r.sub + r.app > 0).length,
        approved, pending, leaveDays: lv.days, leavePending: lv.pendingCount, leaveByType: lv.byType, leaveItems: lv.items,
        expectedExLeave, utilExLeave: expectedExLeave > 0 ? logged / expectedExLeave : 0, rows,
      }
    })
    mem.sort((a, b) => a.dept.localeCompare(b.dept) || a.name.localeCompare(b.name))

    const totalLogged   = sum(mem, m => m.logged)
    const totalExpected = sum(mem, m => m.expected)
    const totalUnfilled = sum(mem, m => m.unfilled)
    const totalShort    = sum(mem, m => m.shortDays)
    const loggedDays    = sum(mem, m => m.loggedDays)
    const totalApproved = sum(mem, m => m.approved)
    const totalPending  = sum(mem, m => m.pending)
    const totalExLeave  = sum(mem, m => m.expectedExLeave)
    const depts         = [...new Set(mem.map(m => m.dept))]

    const areaTotals = {}
    Object.values(x.drillMap).forEach(c => Object.entries(c.sub).forEach(([area, a]) => {
      if (area !== '—') areaTotals[area] = (areaTotals[area] || 0) + a.total
    }))
    const topArea = Object.entries(areaTotals).sort((a, b) => b[1] - a[1])[0] || null

    // ── Workbook + sheet scaffolding ─────────────────────────────────────
    const wb = new ExcelJS.Workbook()
    wb.creator = 'Growthic One'
    wb.created = new Date()
    wb.title   = "Team's Timesheet Insights"
    wb.calcProperties.fullCalcOnLoad = true             // Excel recalculates every formula when the file opens

    const wsS = wb.addWorksheet('Summary')
    const wsM = wb.addWorksheet('Members')
    const wsD = wb.addWorksheet('Daily')
    const wsT = wb.addWorksheet('3-Month Trend')
    const wsE = wb.addWorksheet('Top Entities')
    const wsC = wb.addWorksheet('Client Drill-down')
    const wsN = wb.addWorksheet('Entries')
    const wsL = wb.addWorksheet('Leave')

    const finish = (ws, { cols, lastRow, filter, data = true }) => {
      ws.properties.tabColor = { argb: data ? 'FF45BBF0' : BRAND }
      if (data) ws.views = [{ state: 'frozen', ySplit: 1 }]
      if (filter) ws.autoFilter = `A1:${colL(cols)}${Math.max(lastRow, 2)}`
      ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9, ...(data ? { printTitlesRow: '1:1' } : {}) }
      ws.headerFooter = { oddFooter: '&L&8Growthic One · Team Timesheet Insights&R&8Page &P of &N' }
    }
    const styleHeader = (ws, cols) => {
      const row = ws.getRow(1)
      row.height = 26
      for (let c = 1; c <= cols; c++) {
        const cell = row.getCell(c)
        cell.font      = F({ bold: true, color: { argb: BRAND } })
        cell.fill      = fill(BRAND_LIGHT)
        cell.alignment = { vertical: 'middle', horizontal: c === 1 ? 'left' : 'center', wrapText: true }
        cell.border    = { bottom: { style: 'medium', color: { argb: BRAND } } }
      }
    }
    const put = (ws, values, fmts = []) => {
      const row = ws.addRow(values)
      fmts.forEach((f, i) => { if (f) row.getCell(i + 1).numFmt = f })
      return row
    }
    const widths = (ws, list) => { ws.columns = list.map(width => ({ width })) }
    const topAlign = (ws, cols) => { for (let r = 2; r <= ws.rowCount; r++) for (let c = 1; c <= cols; c++) { const cell = ws.getRow(r).getCell(c); cell.alignment = { ...(cell.alignment || {}), vertical: 'top' } } }
    const alignCol = (ws, col, alignment) => { for (let r = 2; r <= ws.rowCount; r++) { const c = ws.getRow(r).getCell(col); if (c.value !== null && c.value !== undefined) c.alignment = alignment } }
    let cfPrio = 0
    const cfStatus = (ws, ref, col, firstRow, rules) => {
      ws.addConditionalFormatting({
        ref,
        rules: rules.map(([text, bg, fg]) => ({
          type: 'expression', priority: ++cfPrio, formulae: [`${col}${firstRow}="${text}"`],
          style: { fill: cfFill(bg), font: { color: { argb: fg } } },
        })),
      })
    }

    // ── Summary ──────────────────────────────────────────────────────────
    widths(wsS, [38, 40])
    const titleRow = wsS.addRow(["Team's Timesheet Insights"])
    titleRow.getCell(1).font = F({ bold: true, size: 14 })
    titleRow.height = 22

    const section = title => {
      const r = wsS.addRow([title, ''])
      r.height = 22
      ;[1, 2].forEach(c => {
        r.getCell(c).fill = fill(BRAND_LIGHT)
        r.getCell(c).font = F({ bold: true, color: { argb: BRAND } })
        r.getCell(c).alignment = { vertical: 'middle' }
      })
      return r
    }
    const line = (label, value, fmt, opts = {}) => {
      const r = wsS.addRow([label, value])
      r.getCell(1).font = F({ bold: !!opts.bold })
      r.getCell(1).alignment = { vertical: 'top', wrapText: true }
      r.getCell(2).alignment = { vertical: 'top', horizontal: 'left', wrapText: true }
      if (fmt) r.getCell(2).numFmt = fmt
      if (opts.height) r.height = opts.height
      return r.number
    }

    wsS.addRow([])
    line('Period', `${longDate(x.fromISO)} – ${longDate(x.toISO)}`, null, { bold: true })
    line('Members included', mem.length, null, { bold: true })
    line('Member names', mem.map(m => m.name).join(', '), null, { bold: true, height: Math.max(18, 15 * Math.ceil(mem.map(m => m.name).join(', ').length / 36)) })
    line('Generated', ctx.stamp, null, { bold: true })
    line('Generated by', ctx.generatedBy || '', null, { bold: true })
    wsS.addRow([])

    section('Overview')
    line('Avg utilization', totalExpected > 0 ? totalLogged / totalExpected : 0, PCT)
    line('Total logged hours (submitted + approved)', num(totalLogged), HRS)
    line('Total expected hours', totalExpected, HRS)
    line('Total unfilled days', totalUnfilled, '0')
    line('Days under expected hours (logged days under 8h)', totalShort, '0')
    line('Avg hours per logged day', loggedDays > 0 ? totalLogged / loggedDays : 0, HRS)
    const rOnTrackCount = line('Members on track', null, '0')
    line('Top work area', topArea ? topArea[0] : '—')
    line('Top work area share of logged hours', topArea && totalLogged > 0 ? topArea[1] / totalLogged : 0, PCT)
    wsS.addRow([])

    section('Leave')
    line('Leave taken (days)', num(sum(mem, m => m.leaveDays)), '0.0')
    line('Members who took leave', mem.filter(m => m.leaveDays > 0).length, '0')
    line('Leave requests still pending', sum(mem, m => m.leavePending), '0')
    line('Avg utilization excluding leave', totalExLeave > 0 ? totalLogged / totalExLeave : 0, PCT)
    wsS.addRow([])

    section('How these are counted')
    const note = (label, text) => line(label, text, null, { bold: true, height: Math.max(18, 15 * Math.ceil(text.length / 44)) })
    note('Logged hours', 'Submitted and approved entries. Drafts and rejected entries are not counted.')
    note('Expected hours', '8 hours per working day. Sundays and company holidays are not working days, and a member is counted from their joining date. Leave is not subtracted.')
    note('Unfilled day', `A working day older than ${ctx.lockDays} days with no submitted or approved entry.`)
    note('Utilization', 'Logged hours divided by expected hours.')
    note('Status', `On track = utilization ${Math.round(ON_TRACK * 100)}% or more. Behind = ${Math.round(CRITICAL * 100)}% to under ${Math.round(ON_TRACK * 100)}%. Critical = under ${Math.round(CRITICAL * 100)}%.`)
    note('Excluding leave', 'Same as utilization, but approved full-day leave removes that day from expected hours (a half day removes 4 hours).')
    note('Daily status', `Filled = 8h or more submitted or approved. Short = some hours but under 8h. Unfilled = nothing submitted or approved on a day older than ${ctx.lockDays} days. Open = nothing yet, but still inside the last ${ctx.lockDays} days. Leave, Holiday and Weekend as recorded.`)
    note('Leave taken', 'Approved leave up to today within the period. Every calendar day inside a leave counts (weekends and holidays in between too), like the Leave Tracker; a half day counts as 0.5. Pending requests are not counted as taken.')
    note('Top work area', 'The work area with the most submitted hours across all clients and projects (entries with no work area are ignored).')
    finish(wsS, { cols: 2, lastRow: 0, data: false })

    // ── Members ──────────────────────────────────────────────────────────
    const mHeaders = ['Member', 'Department', 'Logged hours', 'Expected hours', 'Utilization %', 'Status', 'Working days', 'Unfilled days', 'Days under 8h',
      'Pending approval hours', 'Approved hours', 'Leave days', 'Expected excl. leave', 'Utilization excl. leave', 'Unfilled dates']
    widths(wsM, [26, 20, 12, 13, 13, 12, 12, 12, 12, 15, 13, 11, 14, 14, 40])
    wsM.addRow(mHeaders)
    styleHeader(wsM, mHeaders.length)
    const statusFormula = r => `IF(E${r}>=${ON_TRACK},"On track",IF(E${r}>=${CRITICAL},"Behind","Critical"))`
    mem.forEach(m => {
      const r = wsM.rowCount + 1
      put(wsM, [
        m.name, m.dept, num(m.logged), m.expected,
        { formula: `IF(D${r}>0,C${r}/D${r},0)`, result: m.util },
        { formula: statusFormula(r), result: statusOf(m.util) },
        m.wdCount, m.unfilled, m.shortDays, num(m.pending), num(m.approved), m.leaveDays, m.expectedExLeave,
        { formula: `IF(M${r}>0,C${r}/M${r},0)`, result: m.utilExLeave },
        m.unfilledDates.join(', '),
      ], [null, null, HRS, HRS, PCT, null, '0', '0', '0', HRS, HRS, '0.0', HRS, PCT, null])
    })
    const mLast = wsM.rowCount
    // Totals live under the table (outside the filter range) so filtering never hides them
    wsM.addRow([])
    const subHead = wsM.addRow([depts.length > 1 ? 'Department subtotals' : 'Team total'])
    subHead.font = F({ bold: true, color: { argb: BRAND } })
    const totalRowFmt = [null, null, HRS, HRS, PCT, null, '0', '0', '0', HRS, HRS, '0.0', HRS, PCT]
    const totalsRow = (label, second, pick, filterFn) => {
      const r = wsM.rowCount + 1
      const set = mem.filter(filterFn)
      const rangeSum = col => pick === 'dept'
        ? { formula: `SUMIF($B$2:$B$${mLast},"${esc(label)}",${col}$2:${col}$${mLast})` }
        : { formula: `SUBTOTAL(109,${col}2:${col}${mLast})` }
      const v = f => sum(set, f)
      const logged = v(m => m.logged), expected = v(m => m.expected), exL = v(m => m.expectedExLeave)
      const utilV = expected > 0 ? logged / expected : 0
      const row = put(wsM, [
        label, second,
        { ...rangeSum('C'), result: num(logged) }, { ...rangeSum('D'), result: expected },
        { formula: `IF(D${r}>0,C${r}/D${r},0)`, result: utilV },
        { formula: statusFormula(r), result: statusOf(utilV) },
        { ...rangeSum('G'), result: v(m => m.wdCount) }, { ...rangeSum('H'), result: v(m => m.unfilled) }, { ...rangeSum('I'), result: v(m => m.shortDays) },
        { ...rangeSum('J'), result: num(v(m => m.pending)) }, { ...rangeSum('K'), result: num(v(m => m.approved)) }, { ...rangeSum('L'), result: v(m => m.leaveDays) },
        { ...rangeSum('M'), result: exL },
        { formula: `IF(M${r}>0,C${r}/M${r},0)`, result: exL > 0 ? logged / exL : 0 },
      ], totalRowFmt)
      row.font = F({ bold: true })
      for (let c = 1; c <= 14; c++) row.getCell(c).fill = fill(GREY_BG)
      return r
    }
    if (depts.length > 1) depts.forEach(d => totalsRow(d, `${mem.filter(m => m.dept === d).length} member(s)`, 'dept', m => m.dept === d))
    totalsRow('All members', `${mem.length} member(s)`, 'all', () => true)
    wsM.getCell(`A${wsM.rowCount}`).border = { top: { style: 'thin', color: { argb: BRAND } } }
    // Utilization colouring follows the Status column (so it tracks the editable thresholds)
    cfStatus(wsM, `E2:E${wsM.rowCount}`, 'F', 2, [['Critical', RED_BG, RED_FG], ['Behind', AMBER_BG, AMBER_FG]])
    cfStatus(wsM, `F2:F${wsM.rowCount}`, 'F', 2, [['Critical', RED_BG, RED_FG], ['Behind', AMBER_BG, AMBER_FG], ['On track', GREEN_BG, GREEN_FG]])
    finish(wsM, { cols: mHeaders.length, lastRow: mLast, filter: true })

    topAlign(wsM, 15)
    alignCol(wsM, 15, { wrapText: true, vertical: 'top', indent: 1 })
    alignCol(wsM, 6, { horizontal: 'center', vertical: 'top' })

    // Summary: members on track counts the Status column, so it follows the thresholds too
    const onTrackCell = wsS.getCell(`B${rOnTrackCount}`)
    onTrackCell.value = { formula: `COUNTIF(Members!F2:F${mLast},"On track")`, result: mem.filter(m => m.util >= ON_TRACK).length }

    // ── Daily ────────────────────────────────────────────────────────────
    const dHeaders = ['Date', 'Day', 'Member', 'Department', 'Logged hours (submitted + approved)', 'Of which approved', 'Expected hours', 'Gap vs expected', 'Status', 'Note']
    widths(wsD, [13, 7, 24, 18, 14, 12, 12, 12, 11, 55])
    wsD.addRow(dHeaders)
    styleHeader(wsD, dHeaders.length)
    mem.forEach(m => m.rows.forEach(r => {
      const rn = wsD.rowCount + 1
      put(wsD, [utc(r.iso), dowOf(r.iso), m.name, m.dept, num(r.sub + r.app), num(r.app), r.expected, { formula: `E${rn}-G${rn}`, result: num(r.sub + r.app - r.expected) }, r.status, r.note],
        [DATEF, null, null, null, HRS, HRS, HRS, '0.0;[Red]-0.0', null, null])
    }))
    const dLast = wsD.rowCount
    if (dLast >= 2) {
      cfStatus(wsD, `H2:I${dLast}`, 'I', 2, [['Unfilled', RED_BG, RED_FG], ['Short', AMBER_BG, AMBER_FG]])
      cfStatus(wsD, `I2:I${dLast}`, 'I', 2, [['Leave', GREY_BG, GREY_FG], ['Holiday', GREY_BG, GREY_FG], ['Weekend', GREY_BG, GREY_FG], ['Filled', GREEN_BG, GREEN_FG]])
    }
    topAlign(wsD, 10)
    alignCol(wsD, 9, { horizontal: 'center', vertical: 'top' })
    alignCol(wsD, 10, { wrapText: true, vertical: 'top', indent: 1 })
    finish(wsD, { cols: dHeaders.length, lastRow: dLast, filter: true })

    // ── 3-Month Trend ────────────────────────────────────────────────────
    widths(wsT, [26, 15, 15, 15])
    wsT.addRow(['Month', 'Hours logged', 'Expected hours', 'Utilization %'])
    styleHeader(wsT, 4)
    x.trendMonths.forEach(t => {
      const first = `${t.year}-${String(t.month + 1).padStart(2, '0')}-01`
      const last  = addD(`${t.month === 11 ? t.year + 1 : t.year}-${String(((t.month + 1) % 12) + 1).padStart(2, '0')}-01`, -1)
      const expected = sum(mem, m => expectedFor(m.dr, first, last))
      const isCurrent = ctx.todayISO >= first && ctx.todayISO <= last && ctx.todayISO < last
      const rn = wsT.rowCount + 1
      put(wsT, [
        isCurrent ? `${t.label} ${t.year} (to ${+ctx.todayISO.slice(8, 10)} ${MON[+ctx.todayISO.slice(5, 7) - 1]})` : `${t.label} ${t.year}`,
        num(t.hours), expected, { formula: `IF(C${rn}>0,B${rn}/C${rn},0)`, result: expected > 0 ? t.hours / expected : 0 },
      ], [null, HRS, HRS, PCT])
    })
    if (wsT.rowCount >= 2) {
      wsT.addConditionalFormatting({ ref: `D2:D${wsT.rowCount}`, rules: [
        { type: 'cellIs', operator: 'lessThan', priority: ++cfPrio, formulae: [CRITICAL], style: { fill: cfFill(RED_BG), font: { color: { argb: RED_FG } } } },
        { type: 'cellIs', operator: 'lessThan', priority: ++cfPrio, formulae: [ON_TRACK], style: { fill: cfFill(AMBER_BG), font: { color: { argb: AMBER_FG } } } },
      ] })
    }
    finish(wsT, { cols: 4, lastRow: wsT.rowCount, filter: false })

    // ── Top Entities ─────────────────────────────────────────────────────
    widths(wsE, [36, 12, 18])
    wsE.addRow(['Entity / client', 'Hours', '% of logged hours'])
    styleHeader(wsE, 3)
    Object.entries(x.entityMap).sort((a, b) => b[1] - a[1]).forEach(([name, hrs]) => {
      put(wsE, [name, num(hrs), totalLogged > 0 ? hrs / totalLogged : 0], [null, HRS, PCT])
    })
    finish(wsE, { cols: 3, lastRow: wsE.rowCount, filter: false })

    // ── Client Drill-down (client → work area rollup) ────────────────────
    widths(wsC, [32, 10, 30, 11, 18, 9])
    wsC.addRow(['Client / project', 'Type', 'Work area', 'Hours', '% of logged hours', 'Entries'])
    styleHeader(wsC, 6)
    const clientRank = {}
    Object.entries(x.drillMap).sort((a, b) => b[1].total - a[1].total).forEach(([client, c], i) => {
      clientRank[client] = i
      Object.entries(c.sub).sort((a, b) => b[1].total - a[1].total).forEach(([area, a]) => {
        put(wsC, [client, c.isInternal ? 'Internal' : 'Client', area, num(a.total), totalLogged > 0 ? a.total / totalLogged : 0, a.entries.length], [null, null, null, HRS, PCT, '0'])
      })
    })
    finish(wsC, { cols: 6, lastRow: wsC.rowCount, filter: true })

    // ── Entries (every status, with a Counts-as-logged flag) ─────────────
    const nHeaders = ['Client / project', 'Work area', 'Employee', 'Department', 'Date', 'Day', 'Month', 'Hours', 'Status', 'Counts as logged?', 'Description']
    widths(wsN, [30, 26, 24, 18, 13, 7, 11, 8, 11, 12, 55])
    wsN.addRow(nHeaders)
    styleHeader(wsN, nHeaders.length)
    const entryRows = []
    mem.forEach(m => (x.entriesByMember[m.dr.id] || []).forEach(e => {
      const isInt = e.work_type === 'internal'
      entryRows.push({
        client: isInt ? (e.internal_project?.name || 'Internal') : (e.clients?.client_name || 'Unknown Client'),
        area:   isInt ? (e.internal_entity?.entity_name || '—') : (e.entity?.entity_name || '—'),
        who: m.name, dept: m.dept, date: e.date, hours: parseFloat(e.hours || 0), status: e.status,
        desc: e.work_description || e.task_description || e.description || '',
      })
    }))
    entryRows.sort((a, b) =>
      (clientRank[a.client] ?? 9999) - (clientRank[b.client] ?? 9999) || a.client.localeCompare(b.client) ||
      a.area.localeCompare(b.area) || a.date.localeCompare(b.date) || a.who.localeCompare(b.who))
    entryRows.forEach(e => {
      put(wsN, [e.client, e.area, e.who, e.dept, utc(e.date), dowOf(e.date), utc(e.date.slice(0, 7) + '-01'), num(e.hours), cap(e.status), (e.status === 'submitted' || e.status === 'approved') ? 'Yes' : 'No', e.desc],
        [null, null, null, null, DATEF, null, MONF, HRS, null, null, null])
    })
    topAlign(wsN, 11)
    alignCol(wsN, 11, { wrapText: true, vertical: 'top', indent: 1 })
    finish(wsN, { cols: nHeaders.length, lastRow: wsN.rowCount, filter: true })

    // ── Leave (one row per leave, clipped to the period) ─────────────────
    widths(wsL, [26, 20, 22, 13, 13, 14, 11])
    wsL.addRow(['Member', 'Department', 'Leave type', 'From', 'To', 'Days in period', 'Status'])
    styleHeader(wsL, 7)
    mem.forEach(m => m.leaveItems.forEach(i => {
      put(wsL, [m.name, m.dept, i.type, utc(i.from), utc(i.to), i.days, cap(i.status)], [null, null, null, DATEF, DATEF, '0.0', null])
    }))
    finish(wsL, { cols: 7, lastRow: wsL.rowCount, filter: true })

    return wb
  }

  // Approved client visit covering this date (or null)
  function _clientVisitForDay(iso, cvs) {
    return (cvs || []).find(c => iso >= c.start_date && iso <= c.end_date) || null
  }
  function _cvDurLabel(d) {
    return d === 'first_half' ? 'First Half' : d === 'second_half' ? 'Second Half' : 'Full Day'
  }
  // Read-only context banner shown for a half-day client visit (full-day
  // visits auto-create an editable entry instead, so they need no banner).
  function _cvContextBanner(cv) {
    const client = cv.clients?.client_name || 'Client'
    const entity = cv.entity?.entity_name ? ' — ' + Utils.escapeHtml(cv.entity.entity_name) : ''
    return `
      <div class="ts-cv-context">
        <span class="ts-cv-context-tag">${_cvDurLabel(cv.duration_type)} · Client Visit</span>
        <div class="ts-cv-context-client">${Utils.escapeHtml(client)}${entity}</div>
        ${cv.reason ? `<div class="ts-cv-context-reason">${Utils.escapeHtml(cv.reason)}</div>` : ''}
      </div>`
  }
  function _getLeaveName(iso, leaves) {
    return _getLeave(iso, leaves)?.leave_types?.name || null
  }
  function _getHalfDayPeriod(iso, leaves) {
    const p = _getLeave(iso, leaves)?.half_day_period || ''
    if (p === 'first_half')  return 'First Half'
    if (p === 'second_half') return 'Second Half'
    return null
  }

  // Working days in the month — Saturday is a working day, only Sunday is off.
  function _weekdaysInMonth(year, month) {
    let count = 0
    const days = new Date(year, month + 1, 0).getDate()
    for (let d = 1; d <= days; d++) {
      const dow = new Date(year, month, d).getDay()
      if (dow !== 0) count++
    }
    return count
  }

  function _leaveDaysInMonth(leaves, mS, mE) {
    let full = 0, half = 0
    ;(leaves || []).forEach(l => {
      if (l.end_date < mS || l.start_date > mE) return
      if (l.is_half_day) {
        const dow = new Date(l.start_date).getDay()
        if (l.start_date >= mS && l.start_date <= mE && dow !== 0) half += 0.5
      } else {
        const s = new Date(Math.max(new Date(l.start_date), new Date(mS)))
        const e = new Date(Math.min(new Date(l.end_date), new Date(mE)))
        for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
          if (d.getDay() !== 0) full++
        }
      }
    })
    return { full, half, total: full + half }
  }

  function _renderDayCol(day) {
    const iso        = _toISO(day)
    const today      = _toISO(new Date())
    const dayEntries = _entries.filter(e => e.date === iso)
    const isToday    = iso === today
    const dayHours   = dayEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)

    // Hard lock: dates more than N days in the past, or any future date
    // (N is temporarily widened — see _editLockDays)
    const diffDays  = Math.floor((new Date(today) - new Date(iso)) / 86400000)
    const isFuture  = iso > today
    const isLocked  = diffDays > _editLockDays()
    const isHoliday = _isHoliday(iso)
    const isSunday  = day.getDay() === 0

    // Leave / WFH status for this day.
    // Half-day leaves are intentionally NOT marked on the timesheet — the
    // employee works the other half and must still log time, so a half-day is
    // treated as a normal working day. Only a full-day leave blocks the day.
    const isFullLeaveDay = _isFullLeaveDay(iso, _myLeaves)
    const isWfhDay       = !isFullLeaveDay && _isWfhDay(iso, _myWfhs)
    const leaveName      = isFullLeaveDay ? _getLeaveName(iso, _myLeaves) : null
    const halfLeaveDay   = !isFullLeaveDay && _isHalfLeaveDay(iso, _myLeaves)
    const halfLeavePeriod = halfLeaveDay ? _getHalfDayPeriod(iso, _myLeaves) : null
    const cvDay          = _clientVisitForDay(iso, _myClientVisits)
    const cvHalf         = cvDay && cvDay.duration_type !== 'full_day'

    // Warn for missing hours on past working days (leave, holiday, and Sunday excluded).
    const isPastNoEntry = !isToday && diffDays > 0 && diffDays <= 7 && dayEntries.length === 0 && !isFullLeaveDay && !isHoliday && !isSunday

    // Determine day-level status
    const drafts    = dayEntries.filter(e => e.status === 'draft').length
    const submitted = dayEntries.filter(e => e.status === 'submitted').length
    const approved  = dayEntries.filter(e => e.status === 'approved').length
    const rejected  = dayEntries.filter(e => e.status === 'rejected').length

    // A day with an unresolved rejection stays fully editable regardless of
    // the lock window — same principle _openEntryModal already applies to a
    // single entry, extended to the whole day so the "Submit Draft" action
    // actually shows once a rejected entry gets edited back into 'draft'.
    // Editing doesn't clear rejection_comment, so it's still the signal to
    // check even after status has already moved off 'rejected'.
    const hasUnresolvedRejection = dayEntries.some(e => e.status === 'rejected' || (e.status === 'draft' && e.rejection_comment))
    const effectiveLocked = isLocked && !hasUnresolvedRejection

    let headerIcon = ''
    if (isPastNoEntry) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" title="No hours logged"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`
    } else if (dayEntries.length && approved === dayEntries.length) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#1D9E75" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`
    } else if (submitted > 0 && drafts === 0 && rejected === 0) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`
    } else if (rejected > 0) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#EF4444" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`
    }

    let footerHtml = ''
    if (effectiveLocked && (isSunday || isHoliday) && dayEntries.length === 0) {
      footerHtml = isSunday
        ? `<div class="ts-day-action ts-day-action--locked">Day Off</div>`
        : `<div class="ts-day-action" style="background:#F0FDF4;color:#059669;border:none;cursor:default;">Holiday</div>`
    } else if (effectiveLocked) {
      footerHtml = `<div class="ts-day-action ts-day-action--locked">Locked</div>`
    } else if (isSunday && dayEntries.length === 0) {
      footerHtml = `<div class="ts-day-action" style="background:var(--surface-2,#F9FAFB);color:var(--text-muted);border:none;cursor:default;">Day Off</div>`
    } else if (isHoliday && dayEntries.length === 0) {
      footerHtml = `<div class="ts-day-action" style="background:#F0FDF4;color:#059669;border:none;cursor:default;">Holiday</div>`
    } else if (isFullLeaveDay && dayEntries.length === 0) {
      footerHtml = `<div class="ts-day-action" style="background:#EEF2FF;color:#6366F1;border:none;cursor:default;">On Leave</div>`
    } else if (drafts > 0 && _p.can_edit) {
      footerHtml = `<button class="ts-day-action ts-day-action--submit ts-submit-day" data-date="${iso}">Submit ${drafts} Draft${drafts > 1 ? 's' : ''}</button>`
    } else if (approved === dayEntries.length && dayEntries.length > 0) {
      footerHtml = `<div class="ts-day-action ts-day-action--approved">Approved</div>`
    } else if (submitted > 0 && drafts === 0 && rejected === 0) {
      footerHtml = `<div class="ts-day-action ts-day-action--review">In Review</div>`
    } else if (rejected > 0) {
      footerHtml = `<div class="ts-day-action ts-day-action--rejected">Has Rejections</div>`
    }

    return `
      <div class="ts-col${isToday ? ' ts-col--today' : ''}${effectiveLocked ? ' ts-col--locked' : ''}${isFullLeaveDay ? ' ts-col--leave' : ''}${isHoliday ? ' ts-col--holiday' : ''}${isSunday ? ' ts-col--off' : ''}">
        <div class="ts-col-header">
          <div class="ts-col-top">
            <span class="ts-col-weekday">${day.toLocaleDateString('en-IN', { weekday:'short' }).toUpperCase()}</span>
            <span class="ts-col-status-icon">${headerIcon}${isSunday ? `<span style="font-size:9px;font-weight:600;background:var(--surface-2,#F3F4F6);color:var(--text-muted);border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;">Day Off</span>` : ''}${isHoliday ? `<span style="font-size:9px;font-weight:600;background:#F0FDF4;color:#059669;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;">Holiday</span>` : ''}${halfLeaveDay ? `<span style="font-size:9px;font-weight:600;background:#EEF2FF;color:#6366F1;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;" title="Half-day leave${halfLeavePeriod ? ' — ' + halfLeavePeriod : ''}">½ Leave</span>` : ''}${isWfhDay ? `<span style="font-size:9px;font-weight:600;background:#ECFDF5;color:#059669;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;">WFH</span>` : ''}${cvDay ? `<span style="font-size:9px;font-weight:600;background:#E0F2FE;color:#0369A1;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;">Visit</span>` : ''}</span>
          </div>
          <span class="ts-col-date${isToday ? ' ts-col-date--today' : ''}">${day.getDate()}</span>
          ${dayHours > 0 ? `<span class="ts-col-hours">${dayHours.toFixed(1)}h</span>` : ''}
        </div>

        <div class="ts-col-body">
          ${isSunday && dayEntries.length === 0 ? `
            <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:20px 8px;text-align:center;flex:1;">
              <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
              <span style="font-size:11px;font-weight:600;color:var(--text-muted);">Day Off</span>
            </div>
          ` : ''}
          ${!isSunday && isHoliday && dayEntries.length === 0 ? `
            <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:20px 8px;text-align:center;flex:1;">
              <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#059669" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
              <span style="font-size:11px;font-weight:600;color:#059669;">Holiday</span>
            </div>
          ` : ''}
          ${!isSunday && !isHoliday && isFullLeaveDay && dayEntries.length === 0 ? `
            <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:20px 8px;text-align:center;flex:1;">
              <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#6366F1" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
              <span style="font-size:11px;font-weight:600;color:#6366F1;">On Leave</span>
              ${leaveName ? `<span style="font-size:10px;color:var(--text-muted);">${Utils.escapeHtml(leaveName)}</span>` : ''}
            </div>
          ` : ''}
          ${cvHalf ? _cvContextBanner(cvDay) : ''}
          ${(!isFullLeaveDay && !isHoliday && !isSunday) || dayEntries.length > 0 ? dayEntries.map(e => _renderCard(e)).join('') : ''}
          ${_p.can_create && !effectiveLocked && !isFuture && !isFullLeaveDay && !isHoliday && !isSunday ? `
            <button class="ts-add-btn" data-date="${iso}">
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              Add Entry
            </button>
          ` : ''}
        </div>

        <div class="ts-col-footer">${footerHtml}</div>
      </div>
    `
  }

  /* ── Entry card ─────────────────────────────────────────── */
  function _renderCard(e) {
    const canAct      = e.status === 'draft' || e.status === 'rejected'
    const isInternal  = e.work_type === 'internal'
    const projName    = isInternal ? (e.internal_project?.name || 'Internal') : (e.clients?.client_name || null)
    const projCode    = isInternal ? (e.internal_project?.project_code || null) : (e.clients?.project_code || null)
    const entityName  = isInternal ? (e.internal_entity?.entity_name || null) : (e.entity?.entity_name || null)
    const desc        = e.work_description || e.task_description || ''
    const lateIcon    = e.is_late ? `<span title="Logged late" style="color:#F59E0B;font-size:11px;">🕐</span>` : ''

    return `
      <div class="ts-card ts-card--${e.status}">
        <div class="ts-card-client">
          ${isInternal ? `<span class="ts-card-type-badge ts-card-type-badge--internal">Internal</span>` : ''}
          ${e.source_client_visit_id ? `<span class="ts-card-type-badge" style="background:#E0F2FE;color:#0369A1;">Client Visit</span>` : ''}
          <span class="ts-card-client-name">${Utils.escapeHtml(projName || '—')}</span>
          ${projCode ? `<span class="ts-card-code">${Utils.escapeHtml(projCode)}</span>` : ''}
          ${lateIcon}
        </div>
        ${entityName ? `<div class="ts-card-entity">${Utils.escapeHtml(entityName)}</div>` : ''}
        ${desc ? `<div class="ts-card-desc" style="white-space:pre-wrap;word-break:break-word;">${Utils.escapeHtml(desc)}</div>` : ''}
        <div class="ts-card-footer">
          <span class="ts-card-hours">${parseFloat(e.hours).toFixed(1)}h</span>
          <span class="badge ${STATUS[e.status]?.cls || 'badge--muted'}">${STATUS[e.status]?.label || e.status}</span>
        </div>
        ${e.rejection_comment ? `
          <div class="ts-card-rejection">
            <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            ${Utils.escapeHtml(e.rejection_comment)}
          </div>
        ` : ''}
        ${e.approval_comment ? `
          <div class="ts-card-rejection" style="background:var(--success-light,#D1FAE5);color:#065F46;border-color:#6EE7B7;">
            <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            ${Utils.escapeHtml(e.approval_comment)}
          </div>
        ` : ''}
        ${canAct ? `
          <div class="ts-card-actions">
            <button class="ts-edit-entry" data-id="${e.id}" title="Edit">
              <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              Edit
            </button>
            <button class="ts-delete-entry" data-id="${e.id}" title="Delete">
              <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
              Delete
            </button>
          </div>
        ` : ''}
      </div>
    `
  }

  /* ── Sidebar ────────────────────────────────────────────── */
  function _renderSidebar(totalHours, clientHours, days, pending) {
    const dayBarsHtml = days.map(d => {
      const iso    = _toISO(d)
      const de     = _entries.filter(e => e.date === iso)
      const h      = de.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
      const allApp = de.length > 0 && de.every(e => e.status === 'approved')
      const allSub = de.length > 0 && de.every(e => ['submitted','approved'].includes(e.status))
      const hasDraft = de.some(e => e.status === 'draft')
      const color  = allApp ? '#1D9E75' : allSub ? '#F59E0B' : hasDraft ? '#0F4799' : 'var(--border)'
      const pct    = Math.max(h > 0 ? Math.round((h / 9) * 100) : 0, 0)
      const label  = d.toLocaleDateString('en-IN', { weekday:'short' }).slice(0,1)
      return `
        <div class="ts-sb-bar-wrap">
          <span class="ts-sb-bar-val">${h > 0 ? h.toFixed(0) : ''}</span>
          <div class="ts-sb-bar-track">
            <div class="ts-sb-bar-fill" style="height:${pct}%;background:${color};"></div>
          </div>
          <span class="ts-sb-bar-label">${label}</span>
        </div>
      `
    }).join('')

    const clientLegend = Object.entries(clientHours).map(([name, h], i) => `
      <div class="ts-sb-legend-row">
        <span class="ts-sb-legend-dot" style="background:${CHART_COLORS[i % CHART_COLORS.length]};"></span>
        <span class="ts-sb-legend-name">${Utils.escapeHtml(name)}</span>
        <span class="ts-sb-legend-val">${h.toFixed(0)}h</span>
      </div>
    `).join('')

    const pendingHtml = pending.length ? `
      <div class="ts-sb-section">
        <div class="ts-sb-label">Pending</div>
        ${pending.map(d => {
          const iso  = _toISO(d)
          const dHrs = _entries.filter(e => e.date === iso && e.status === 'draft')
                               .reduce((s, e) => s + parseFloat(e.hours || 0), 0)
          const dateLabel = d.toLocaleDateString('en-IN', { month:'short', day:'numeric' })
          return `
            <div class="ts-sb-pending-row">
              <span>${dateLabel}</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span style="font-weight:600;font-size:12px;">${dHrs.toFixed(0)}h</span>
                ${_p.can_edit ? `<button class="btn btn--xs ts-submit-day" data-date="${iso}" style="background:#EF4444;color:#fff;border:none;border-radius:6px;padding:2px 8px;font-size:11px;font-weight:600;cursor:pointer;">Fix</button>` : ''}
              </div>
            </div>
          `
        }).join('')}
      </div>
    ` : ''

    return `
      <div class="ts-sb-section">
        <div class="ts-sb-label">Weekly Hours</div>
        <div class="ts-sb-total">${totalHours.toFixed(1)}</div>
        <div class="ts-sb-bars">${dayBarsHtml}</div>
      </div>

      ${Object.keys(clientHours).length ? `
        <div class="ts-sb-section" style="margin-top:20px;">
          <div class="ts-sb-label">Distribution</div>
          <div class="ts-sb-donut-wrap">
            <canvas id="ts-donut" width="120" height="120"></canvas>
          </div>
          <div class="ts-sb-legend">${clientLegend}</div>
        </div>
      ` : ''}

      ${pendingHtml}

      <div id="ts-missed-wrap" style="margin-top:20px;">
        <p class="loading-text" style="font-size:12px;">Loading missed days…</p>
      </div>
    `
  }

  async function _loadMissedSection() {
    const wrap = document.getElementById('ts-missed-wrap')
    if (!wrap) return
    if (!_missedNavMonth) _missedNavMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1)

    const y  = _missedNavMonth.getFullYear()
    const m  = _missedNavMonth.getMonth() + 1
    const mS = `${y}-${String(m).padStart(2,'0')}-01`
    const mE = `${y}-${String(m).padStart(2,'0')}-${new Date(y, m, 0).getDate()}`

    const [{ data: monthEntries }, leaveData] = await Promise.all([
      API.getTimesheetEntries(_user.id, mS, mE),
      API.getApprovedLeaveForEmployee(_user.id),
    ])

    const missed = _getMissedDays(y, m, monthEntries || [], leaveData.leaves || [])
    wrap.innerHTML = _renderMissedSection(missed, _missedNavMonth, null, null, true)

    wrap.querySelector('.ts-missed-prev')?.addEventListener('click', () => {
      _missedNavMonth = new Date(_missedNavMonth.getFullYear(), _missedNavMonth.getMonth() - 1, 1)
      _loadMissedSection()
    })
    wrap.querySelector('.ts-missed-next')?.addEventListener('click', () => {
      const next = new Date(_missedNavMonth.getFullYear(), _missedNavMonth.getMonth() + 1, 1)
      if (next <= new Date()) { _missedNavMonth = next; _loadMissedSection() }
    })
  }

  function _initSidebarChart(clientHours) {
    const canvas = document.getElementById('ts-donut')
    if (!canvas || typeof Chart === 'undefined') return
    if (_sideChart) { _sideChart.destroy(); _sideChart = null }
    const labels = Object.keys(clientHours)
    const data   = Object.values(clientHours)
    if (!labels.length) return
    _sideChart = new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels,
        datasets: [{ data, backgroundColor: CHART_COLORS.slice(0, data.length), borderWidth: 2, borderColor: '#fff' }],
      },
      options: {
        cutout: '68%',
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: ctx => ` ${ctx.label}: ${ctx.parsed.toFixed(1)}h` } } },
      },
    })
  }

  /* ── Per-day submit ─────────────────────────────────────── */
  async function _submitDay(date) {
    const draftIds = _entries.filter(e => e.date === date && e.status === 'draft').map(e => e.id)
    if (!draftIds.length) return

    const now      = new Date()
    const nowISO   = now.toISOString()
    // is_late: submitted more than 24 hours after the log date
    const logDate  = new Date(date + 'T00:00:00')
    const isLate   = (now - logDate) > 24 * 60 * 60 * 1000

    const { error } = await Config.supabase
      .from('timesheets')
      .update({ status: 'submitted', submitted_at: nowISO, is_late: isLate, updated_at: nowISO })
      .in('id', draftIds)
      .eq('employee_id', _user.id)

    if (error) {
      Utils.showToast('Failed to submit. Try again.', 'error')
    } else {
      if (_user.manager_id) {
        API.createNotification({
          recipient_employee_id: _user.manager_id,
          type: 'info',
          message: `${_user.name} submitted timesheet entries for ${date}.`,
          module: 'timesheet',
        })
      }
      Utils.showToast('Entries submitted for review.', 'success')
      await _loadWeek()
    }
  }

  /* ── Entry modal (create + edit) ────────────────────────── */
  function _openEntryModal(preDate = null, existingEntry = null) {
    const isEdit        = !!existingEntry
    const todayISO      = _toISO(new Date())
    const normalMinISO  = (() => { const d = new Date(); d.setDate(d.getDate() - _editLockDays()); return _toISO(d) })()
    // A rejected entry stays editable no matter how old its date is — being
    // rejected is what re-opens it, not the calendar. Pull the floor back to
    // the entry's own date so its pre-filled value is never treated as
    // invalid, without opening the door to picking an even older date.
    const minDateISO    = (isEdit && existingEntry.status === 'rejected' && existingEntry.date < normalMinISO)
      ? existingEntry.date
      : normalMinISO
    const weekStartISO  = _toISO(_weekStart)
    const weekEndISO    = _toISO(_weekEnd(_weekStart))
    const defaultDate   = preDate
      ? (preDate < minDateISO ? minDateISO : preDate)           // clamp if somehow passed a locked date
      : (todayISO >= weekStartISO && todayISO <= weekEndISO ? todayISO : weekStartISO)

    // Resolve work type for edit mode
    const preWorkType = existingEntry?.work_type || 'client'

    // Client mode pre-fill
    const preClientId      = existingEntry?.client_id || ''
    const preClient        = preClientId ? _clients.find(c => c.id === preClientId) : null
    const preClientDisplay = preClient ? `${preClient.project_code} — ${preClient.client_name}` : ''
    const preClientEntities = preClient?.client_entities || []
    const preEntityId      = existingEntry?.entity_id || ''

    // Internal mode pre-fill
    const preIntProjId     = existingEntry?.internal_project_id || ''
    const preIntProj       = preIntProjId ? _internalProjects.find(p => p.id === preIntProjId) : null
    const preIntProjDisplay = preIntProj ? `${preIntProj.project_code} — ${preIntProj.name}` : ''
    const preIntWorkAreas  = preIntProj?.internal_project_entities || []
    const preIntEntityId   = existingEntry?.internal_entity_id || ''

    Utils.openModal(`
      <div class="modal-header">
        <h3 class="modal-title">${isEdit ? 'Edit Entry' : 'Log Time Entry'}</h3>
        <button class="modal-close" onclick="Utils.closeModal()">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <div id="ts-modal-err" class="alert alert--danger" style="display:none;margin-bottom:12px;"></div>

        <!-- Work Type toggle -->
        <div class="form-group" style="margin-bottom:16px;">
          <label class="form-label">Work Type</label>
          <div class="ts-work-type-toggle">
            <button type="button" class="ts-wt-btn${preWorkType === 'client' ? ' ts-wt-btn--active' : ''}" data-type="client">Client Work</button>
            <button type="button" class="ts-wt-btn${preWorkType === 'internal' ? ' ts-wt-btn--active' : ''}" data-type="internal">Internal Work</button>
          </div>
          <input type="hidden" id="ts-f-work-type" value="${preWorkType}" />
        </div>

        <div class="form-row">
          <div class="form-group">
            <label class="form-label">Date <span class="required">*</span></label>
            <input class="form-input" type="date" id="ts-f-date"
              min="${minDateISO}" max="${todayISO}"
              value="${existingEntry?.date || defaultDate}" />
          </div>
          <div class="form-group">
            <label class="form-label">Hours <span class="required">*</span></label>
            <input class="form-input" type="number" id="ts-f-hours"
              min="0.5" max="12" step="0.5"
              value="${existingEntry?.hours || ''}"
              placeholder="e.g. 2.5" />
          </div>
        </div>

        <!-- CLIENT work fields -->
        <div id="ts-client-fields" style="${preWorkType === 'internal' ? 'display:none;' : ''}">
          <div class="form-group">
            <label class="form-label">Client / Project <span class="required">*</span></label>
            <div class="custom-select-wrap" id="ts-client-wrap" style="min-width:0;">
              <input class="form-input" type="text" id="ts-f-client-search"
                placeholder="Type to search client or project code…"
                autocomplete="off"
                value="${Utils.escapeHtml(preClientDisplay)}" />
              <div class="custom-select-dropdown" id="ts-client-dropdown"
                   style="display:none;position:absolute;width:100%;left:0;z-index:200;">
                <div class="custom-select-list" id="ts-client-list"></div>
              </div>
            </div>
            <input type="hidden" id="ts-f-client" value="${preClientId}" />
          </div>
          <div class="form-group" id="ts-entity-wrap" style="${preClientEntities.length ? '' : 'display:none;'}">
            <label class="form-label">Entity <span class="required">*</span></label>
            <select class="form-select" id="ts-f-entity">
              <option value="">— Select entity —</option>
              ${preClientEntities.map(en => `<option value="${en.id}" ${preEntityId === en.id ? 'selected' : ''}>${Utils.escapeHtml(en.entity_name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <!-- INTERNAL work fields -->
        <div id="ts-internal-fields" style="${preWorkType === 'client' ? 'display:none;' : ''}">
          <div class="form-group">
            <label class="form-label">Internal Project <span class="required">*</span></label>
            <div class="custom-select-wrap" id="ts-int-wrap" style="min-width:0;">
              <input class="form-input" type="text" id="ts-f-int-search"
                placeholder="Type to search internal project…"
                autocomplete="off"
                value="${Utils.escapeHtml(preIntProjDisplay)}" />
              <div class="custom-select-dropdown" id="ts-int-dropdown"
                   style="display:none;position:absolute;width:100%;left:0;z-index:200;">
                <div class="custom-select-list" id="ts-int-list"></div>
              </div>
            </div>
            <input type="hidden" id="ts-f-int-project" value="${preIntProjId}" />
          </div>
          <div class="form-group" id="ts-workarea-wrap" style="${preIntWorkAreas.length ? '' : 'display:none;'}">
            <label class="form-label">Work Area <span class="required">*</span></label>
            <select class="form-select" id="ts-f-workarea">
              <option value="">— Select work area —</option>
              ${preIntWorkAreas.map(wa => `<option value="${wa.id}" ${preIntEntityId === wa.id ? 'selected' : ''}>${Utils.escapeHtml(wa.entity_name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">Work Description <span class="required">*</span></label>
          <textarea class="form-input" id="ts-f-desc" rows="3"
            placeholder="Describe what you worked on…"
            required minlength="10"
            style="resize:vertical;">${Utils.escapeHtml(existingEntry?.work_description || existingEntry?.task_description || '')}</textarea>
          <span style="font-size:11px;color:var(--text-muted);margin-top:3px;display:block;">Minimum 10 characters. Be specific — what did you actually do?</span>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn--ghost" onclick="Utils.closeModal()">Cancel</button>
        <button class="btn btn--primary" id="ts-modal-save">${isEdit ? 'Update Entry' : 'Save Entry'}</button>
      </div>
    `, { width: '520px' })

    // ── Work Type toggle ─────────────────────────────────────
    document.querySelectorAll('.ts-wt-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.ts-wt-btn').forEach(b => b.classList.remove('ts-wt-btn--active'))
        btn.classList.add('ts-wt-btn--active')
        document.getElementById('ts-f-work-type').value = btn.dataset.type
        const isInt = btn.dataset.type === 'internal'
        document.getElementById('ts-client-fields').style.display   = isInt ? 'none' : ''
        document.getElementById('ts-internal-fields').style.display = isInt ? '' : 'none'
      })
    })

    // ── Client combobox ──────────────────────────────────────
    _bindCombobox({
      searchId:   'ts-f-client-search',
      dropdownId: 'ts-client-dropdown',
      listId:     'ts-client-list',
      wrapId:     'ts-client-wrap',
      hiddenId:   'ts-f-client',
      items:      _clients,
      getLabel:   c => c.client_name,
      getCode:    c => c.project_code,
      getId:      c => c.id,
      onSelect:   id => {
        const client   = _clients.find(c => c.id === id)
        const entities = client?.client_entities || []
        const wrap     = document.getElementById('ts-entity-wrap')
        const sel      = document.getElementById('ts-f-entity')
        if (entities.length) {
          sel.innerHTML = '<option value="">— Select entity —</option>' +
            entities.map(en => `<option value="${en.id}">${Utils.escapeHtml(en.entity_name)}</option>`).join('')
          wrap.style.display = ''
        } else { sel.innerHTML = ''; wrap.style.display = 'none' }
      },
    })

    // ── Internal project combobox ────────────────────────────
    _bindCombobox({
      searchId:   'ts-f-int-search',
      dropdownId: 'ts-int-dropdown',
      listId:     'ts-int-list',
      wrapId:     'ts-int-wrap',
      hiddenId:   'ts-f-int-project',
      items:      _internalProjects,
      getLabel:   p => p.name,
      getCode:    p => p.project_code,
      getId:      p => p.id,
      onSelect:   id => {
        const proj      = _internalProjects.find(p => p.id === id)
        const workAreas = proj?.internal_project_entities || []
        const wrap      = document.getElementById('ts-workarea-wrap')
        const sel       = document.getElementById('ts-f-workarea')
        if (workAreas.length) {
          sel.innerHTML = '<option value="">— Select work area —</option>' +
            workAreas.map(wa => `<option value="${wa.id}">${Utils.escapeHtml(wa.entity_name)}</option>`).join('')
          wrap.style.display = ''
        } else { sel.innerHTML = ''; wrap.style.display = 'none' }
      },
    })

    // ── Save ─────────────────────────────────────────────────
    document.getElementById('ts-modal-save')?.addEventListener('click', async () => {
      const errEl    = document.getElementById('ts-modal-err')
      const saveBtn  = document.getElementById('ts-modal-save')
      errEl.style.display = 'none'

      const date      = document.getElementById('ts-f-date').value
      const hours     = parseFloat(document.getElementById('ts-f-hours').value)
      const workType  = document.getElementById('ts-f-work-type').value
      const desc      = document.getElementById('ts-f-desc').value.trim()

      const clientId      = document.getElementById('ts-f-client').value || null
      const entityId      = document.getElementById('ts-f-entity')?.value || null
      const intProjId     = document.getElementById('ts-f-int-project').value || null
      const intEntityId   = document.getElementById('ts-f-workarea')?.value || null

      const errs = []
      if (!date)                      errs.push('Date is required.')
      if (date > todayISO)            errs.push('Cannot log entries for future dates.')
      if (date < minDateISO)          errs.push('This date is outside the editable window.')
      if (isNaN(hours) || hours <= 0) errs.push('Hours must be greater than 0.')
      if (hours > 12)                 errs.push('Hours cannot exceed 12 per entry.')
      if (!desc || desc.length < 10)   errs.push('Work description is required (min 10 characters).')

      if (workType === 'client') {
        if (!clientId)                errs.push('Please select a client.')
        const clientObj    = _clients.find(c => c.id === clientId)
        const hasEntities  = (clientObj?.client_entities || []).length > 0
        if (hasEntities && !entityId) errs.push('Please select an entity for this client.')
      } else {
        if (!intProjId)               errs.push('Please select an internal project.')
        const intProjObj   = _internalProjects.find(p => p.id === intProjId)
        const hasWorkAreas = (intProjObj?.internal_project_entities || []).length > 0
        if (hasWorkAreas && !intEntityId) errs.push('Please select a work area for this project.')
      }

      if (errs.length) { errEl.textContent = errs[0]; errEl.style.display = 'block'; return }

      saveBtn.disabled    = true
      saveBtn.textContent = isEdit ? 'Updating…' : 'Saving…'

      const clientObj = workType === 'client' ? _clients.find(c => c.id === clientId) : null
      const intProj   = workType === 'internal' ? _internalProjects.find(p => p.id === intProjId) : null

      const payload = {
        date,
        hours,
        work_type:            workType,
        client_id:            workType === 'client' ? clientId : null,
        entity_id:            workType === 'client' ? (entityId || null) : null,
        project_code:         workType === 'client' ? (clientObj?.project_code || null) : (intProj?.project_code || null),
        internal_project_id:  workType === 'internal' ? intProjId : null,
        internal_entity_id:   workType === 'internal' ? (intEntityId || null) : null,
        work_description:     desc,
        task_description:     desc,
        updated_at:           new Date().toISOString(),
      }

      let error
      if (isEdit) {
        if (existingEntry.status === 'rejected') payload.status = 'draft'
        ;({ error } = await Config.supabase.from('timesheets').update(payload).eq('id', existingEntry.id).eq('employee_id', _user.id))
      } else {
        ;({ error } = await Config.supabase.from('timesheets').insert({ ...payload, employee_id: _user.id, status: 'draft' }))
      }

      saveBtn.disabled    = false
      saveBtn.textContent = isEdit ? 'Update Entry' : 'Save Entry'

      if (error) { errEl.textContent = error.message; errEl.style.display = 'block' }
      else { Utils.closeModal(); Utils.showToast(isEdit ? 'Entry updated.' : 'Entry logged.', 'success'); await _loadWeek() }
    })
  }

  /* ── Reusable combobox binder ────────────────────────────── */
  function _bindCombobox({ searchId, dropdownId, listId, wrapId, hiddenId, items, getLabel, getCode, getId, onSelect }) {
    const searchEl   = document.getElementById(searchId)
    const dropdownEl = document.getElementById(dropdownId)
    const listEl     = document.getElementById(listId)
    const hiddenEl   = document.getElementById(hiddenId)
    if (!searchEl || !dropdownEl || !listEl || !hiddenEl) return

    function renderList(subset) {
      listEl.innerHTML = subset.length
        ? subset.map(item => `
            <div class="custom-select-item"
                 data-id="${getId(item)}"
                 data-name="${Utils.escapeHtml(getLabel(item))}"
                 data-code="${Utils.escapeHtml(getCode(item))}">
              <span>${Utils.escapeHtml(getLabel(item))}</span>
              <span class="text-muted text-sm">${Utils.escapeHtml(getCode(item))}</span>
            </div>`).join('')
        : '<div class="custom-select-empty">No results found</div>'

      listEl.querySelectorAll('.custom-select-item').forEach(el => {
        el.addEventListener('mousedown', ev => {
          ev.preventDefault()
          hiddenEl.value         = el.dataset.id
          searchEl.value         = `${el.dataset.code} — ${el.dataset.name}`
          dropdownEl.style.display = 'none'
          if (onSelect) onSelect(el.dataset.id)
        })
      })
    }

    searchEl.addEventListener('focus', () => { renderList(items); dropdownEl.style.display = 'block' })
    searchEl.addEventListener('input', () => {
      const q = searchEl.value.trim().toLowerCase()
      hiddenEl.value = ''
      renderList(q ? items.filter(i => getLabel(i).toLowerCase().includes(q) || getCode(i).toLowerCase().includes(q)) : items)
      dropdownEl.style.display = 'block'
    })
    searchEl.addEventListener('blur', () => setTimeout(() => { dropdownEl.style.display = 'none' }, 150))

    document.addEventListener('click', function _close(e) {
      if (!document.getElementById(wrapId)?.contains(e.target)) {
        dropdownEl.style.display = 'none'
        document.removeEventListener('click', _close)
      }
    })
  }

  async function _deleteEntry(id) {
    if (!confirm('Delete this entry?')) return
    const { error } = await Config.supabase
      .from('timesheets')
      .delete()
      .eq('id', id)
      .eq('employee_id', _user.id)
      .in('status', ['draft', 'rejected'])

    if (error) {
      Utils.showToast('Failed to delete entry.', 'error')
    } else {
      _entries = _entries.filter(e => e.id !== id)
      _renderWeek()
    }
  }

  /* ══════════════════════════════════════════════════════════
     MISSED DAYS — helpers + rendering
  ══════════════════════════════════════════════════════════ */

  function _isHoliday(isoDate) {
    return _holidays.includes(isoDate)
  }

  // Returns array of YYYY-MM-DD strings that are missed/locked for the given month
  function _getMissedDays(year, month, entries, leaves) {
    const today   = new Date()
    const cutoff  = new Date(today)
    cutoff.setDate(cutoff.getDate() - _editLockDays())
    cutoff.setHours(23, 59, 59, 999)

    const daysInMonth = new Date(year, month, 0).getDate()
    const entryDates  = new Set((entries || []).filter(e => e.status === 'submitted' || e.status === 'approved').map(e => e.date))
    const missed      = []

    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(year, month - 1, d)
      if (date > cutoff) continue               // still within editable window
      if (date.getDay() === 0) continue          // Sunday
      const iso = _toISO(date)                  // use local time (not UTC) to match stored entry dates
      if (_isHoliday(iso)) continue              // company holiday
      if (_isFullLeaveDay(iso, leaves)) continue // approved full-day leave
      if (!entryDates.has(iso)) missed.push(iso)
    }
    return missed
  }

  function _renderMissedSection(missed, navMonth, onPrev, onNext, compact = false) {
    const monthLabel = navMonth.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
    const year       = navMonth.getFullYear()
    const month      = navMonth.getMonth() + 1
    const daysInMonth = new Date(year, month, 0).getDate()
    const missedSet  = new Set(missed)

    // Build mini calendar
    const firstDay  = new Date(year, month - 1, 1).getDay() // 0=Sun
    // Shift so Mon=0 … Sun=6
    const startOffset = firstDay === 0 ? 6 : firstDay - 1

    const dayHeaders = ['M','T','W','T','F','S','S'].map(d =>
      `<div class="ts-missed-cal-hdr">${d}</div>`
    ).join('')

    let cells = ''
    for (let i = 0; i < startOffset; i++) cells += `<div></div>`
    for (let d = 1; d <= daysInMonth; d++) {
      const iso    = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`
      const date   = new Date(year, month - 1, d)
      const isSun  = date.getDay() === 0
      const isHol  = _isHoliday(iso)
      const isMiss = missedSet.has(iso)
      const cls    = isMiss ? 'ts-missed-cal-day--missed'
                   : (isSun || isHol) ? 'ts-missed-cal-day--off'
                   : 'ts-missed-cal-day--ok'
      cells += `<div class="ts-missed-cal-day ${cls}" title="${iso}">${d}</div>`
    }

    return `
      <div class="ts-missed-section${compact ? ' ts-missed-section--compact' : ''}">
        <div class="ts-missed-header">
          <div class="ts-missed-kpi-value${missed.length > 0 ? ' ts-missed-kpi-value--alert' : ''}">${missed.length}</div>
          <div class="ts-missed-nav">
            <button class="btn btn--ghost btn--xs ts-missed-prev">&lsaquo;</button>
            <span class="ts-missed-month-label">${monthLabel}</span>
            <button class="btn btn--ghost btn--xs ts-missed-next">&rsaquo;</button>
          </div>
        </div>
        <div class="ts-missed-kpi-label">Missed Timesheet Day${missed.length !== 1 ? 's' : ''}</div>
        <div class="ts-missed-calendar">
          <div class="ts-missed-cal-grid">
            ${dayHeaders}
            ${cells}
          </div>
          ${missed.length > 0
            ? `<div class="ts-missed-legend"><span class="ts-missed-dot ts-missed-dot--missed"></span> Missed &nbsp; <span class="ts-missed-dot ts-missed-dot--off"></span> Off / Holiday</div>`
            : `<div class="ts-missed-legend" style="color:var(--success);">No missed days this month</div>`
          }
        </div>
      </div>
    `
  }

  /* ══════════════════════════════════════════════════════════
     TEAM'S TIMESHEET TAB — two-panel layout
  ══════════════════════════════════════════════════════════ */
  async function _loadTeamTab() {
    // Reset drill-down state each time the tab loads fresh
    _teamView       = 'list'
    _teamSelEmpObj  = null
    _teamPersonTab  = 'week'
    _teamPersonWeek = _getMondayOf(new Date())

    _updateTeamToolbar()

    // Scaffold the two-panel layout
    const content = document.getElementById('ts-content')
    if (content) {
      content.innerHTML = `
        <div class="ts-team-layout">
          <div class="ts-team-sidebar" id="ts-team-sidebar-panel"></div>
          <div class="ts-team-main" id="ts-team-main-panel">
            <p class="loading-text">Loading…</p>
          </div>
        </div>
      `
    }

    await _fetchTeamWeek()
  }

  /* Update toolbar: week nav in list mode, person week nav in person mode */
  function _updateTeamToolbar() {
    const toolbar = document.getElementById('ts-toolbar-actions')
    if (!toolbar) return

    if (_teamView === 'list') {
      toolbar.innerHTML = `
        <div style="display:flex;align-items:center;gap:6px;">
          <button class="btn btn--ghost btn--sm" id="ts-team-prev">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <span id="ts-team-week-label" style="font-size:13px;font-weight:600;min-width:180px;text-align:center;">${_weekLabel(_teamWeek)}</span>
          <button class="btn btn--ghost btn--sm" id="ts-team-next">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
      `
      document.getElementById('ts-team-prev')?.addEventListener('click', () => {
        _teamWeek.setDate(_teamWeek.getDate() - 7); _fetchTeamWeek()
      })
      document.getElementById('ts-team-next')?.addEventListener('click', () => {
        _teamWeek.setDate(_teamWeek.getDate() + 7); _fetchTeamWeek()
      })
    } else {
      // Person mode: toolbar is empty; week nav is inside the person view header
      toolbar.innerHTML = ''
    }
  }

  async function _fetchTeamWeek() {
    const label = document.getElementById('ts-team-week-label')
    if (label) label.textContent = _weekLabel(_teamWeek)
    _teamSelectedIds.clear()

    const mainPanel = document.getElementById('ts-team-main-panel')
    if (mainPanel) mainPanel.innerHTML = '<p class="loading-text">Loading team submissions…</p>'

    const from = _toISO(_teamWeek)
    const to   = _toISO(_weekEnd(_teamWeek))

    const reporteeIds = _directReports.map(e => e.id)
    // Always fetch ALL statuses (including drafts) for the team view — managers need
    // visibility into who has/hasn't logged time, not just who has submitted.
    // Approval actions gate on 'submitted' status independently.
    const { data, error } = await API.getTeamTimesheetEntries(from, to, _teamEmpId || null, reporteeIds.length ? reporteeIds : null, _user.id, true)
    if (error) { Utils.showToast('Failed to load team data.', 'error'); return }
    _teamEntries = data || []

    _renderTeamSidebar()
    _renderTeamAllView()
  }

  /* ── Sidebar ─────────────────────────────────────────────── */
  function _renderTeamSidebar() {
    const sidebar = document.getElementById('ts-team-sidebar-panel')
    if (!sidebar) return

    // Build per-employee summaries for the sidebar from _teamEntries
    const empMap = {}
    _teamEntries.forEach(e => {
      const empId = e.employee_id
      if (!empMap[empId]) empMap[empId] = { emp: e.employees, hours: 0, pending: 0 }
      empMap[empId].hours   += parseFloat(e.hours || 0)
      if (e.status === 'submitted') empMap[empId].pending++
    })

    // Also include direct reports with no entries this week (so we can drill in)
    _directReports.forEach(dr => {
      if (!empMap[dr.id]) empMap[dr.id] = { emp: dr, hours: 0, pending: 0 }
    })

    const isAllActive = _teamView === 'list'

    const empCards = Object.values(empMap).map(({ emp, hours, pending }) => {
      const name    = emp?.name || 'Unknown'
      const dept    = emp?.department ? emp.department.replace(/_/g, ' ') : ''
      const imgUrl  = emp?.profile_image_url || null
      const empId   = emp?.id || ''
      const isActive = _teamView === 'person' && _teamSelEmpObj?.id === empId

      return `
        <div class="ts-emp-card${isActive ? ' ts-emp-card--active' : ''}" data-emp-id="${empId}">
          <div class="ts-emp-card-avatar">
            ${imgUrl ? `<img src="${Utils.escapeHtml(imgUrl)}" alt="">` : Utils.getInitials(name)}
          </div>
          <div class="ts-emp-card-info">
            <div class="ts-emp-card-name">${Utils.escapeHtml(name)}</div>
            ${dept ? `<div class="ts-emp-card-dept">${Utils.escapeHtml(dept)}</div>` : ''}
          </div>
          <div class="ts-emp-card-meta">
            <span class="ts-emp-card-hours">${hours.toFixed(1)}h</span>
            ${pending ? `<span class="ts-emp-card-pending">${pending} pend.</span>` : ''}
          </div>
        </div>
      `
    }).join('')

    sidebar.innerHTML = `
      <div class="ts-sidebar-all${isAllActive ? ' ts-sidebar-all--active' : ''}" id="ts-sidebar-all-btn">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
        All Submissions
      </div>
      <div class="ts-sidebar-divider">Team Members</div>
      ${empCards}
    `

    // Bind "All Submissions"
    sidebar.querySelector('#ts-sidebar-all-btn')?.addEventListener('click', () => {
      _teamView      = 'list'
      _teamSelEmpObj = null
      _updateTeamToolbar()
      _renderTeamSidebar()
      _renderTeamAllView()
    })

    // Bind employee cards
    sidebar.querySelectorAll('.ts-emp-card[data-emp-id]').forEach(card => {
      card.addEventListener('click', () => {
        const empId  = card.dataset.empId
        const empObj = _teamEntries.find(e => e.employee_id === empId)?.employees
                    || _directReports.find(e => e.id === empId)
        if (!empObj) return
        _teamView            = 'person'
        _teamSelEmpObj       = empObj
        _teamPersonTab       = 'week'
        _teamPersonWeek      = _getMondayOf(new Date())
        _insightsPersonMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
        _missedTeamMonth     = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
        _updateTeamToolbar()
        _renderTeamSidebar()
        _loadPersonWeek()
      })
    })
  }

  /* ── All Submissions view (existing accordion/table) ─────── */
  function _renderTeamAllView() {
    const mainPanel = document.getElementById('ts-team-main-panel')
    if (!mainPanel) return

    const empMap = {}
    _teamEntries.forEach(e => {
      const empId = e.employee_id
      if (!empMap[empId]) empMap[empId] = { emp: e.employees, entries: [] }
      empMap[empId].entries.push(e)
    })
    const groups = Object.values(empMap)

    const submitted = _teamEntries.filter(e => e.status === 'submitted').length
    const approved  = _teamEntries.filter(e => e.status === 'approved').length
    const rejected  = _teamEntries.filter(e => e.status === 'rejected').length
    const drafts    = _teamEntries.filter(e => e.status === 'draft').length
    const totalHrs  = _teamEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)

    // Entries this manager/HR is actually allowed to act on — the same gate
    // the per-row Approve/Reject buttons use, so bulk selection can never
    // reach a row (e.g. the viewer's own entry) the single-entry flow blocks.
    const allPendingIds = _teamEntries
      .filter(e => e.status === 'submitted' && _canApproveEmployee(e.employee_id))
      .map(e => e.id)
    // Drop any stale selection left over from a previous week/filter.
    _teamSelectedIds.forEach(id => { if (!allPendingIds.includes(id)) _teamSelectedIds.delete(id) })

    const statCards = _p.can_approve ? `
        <div class="stat-card">
          <div class="stat-label">Awaiting Review</div>
          <div class="stat-value stat-value--warning">${submitted}</div>
          <div class="stat-delta">need your action</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Approved</div>
          <div class="stat-value stat-value--positive">${approved}</div>
          <div class="stat-delta">confirmed</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Rejected</div>
          <div class="stat-value${rejected > 0 ? ' stat-value--negative' : ''}">${rejected}</div>
          <div class="stat-delta">sent back</div>
        </div>` : `
        <div class="stat-card">
          <div class="stat-label">Drafts</div>
          <div class="stat-value">${drafts}</div>
          <div class="stat-delta">in progress</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Submitted</div>
          <div class="stat-value stat-value--warning">${submitted}</div>
          <div class="stat-delta">awaiting approval</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Approved</div>
          <div class="stat-value stat-value--positive">${approved}</div>
          <div class="stat-delta">confirmed</div>
        </div>`

    mainPanel.innerHTML = `
      <div class="grid-4 mb-4">
        <div class="stat-card">
          <div class="stat-label">Total Hours</div>
          <div class="stat-value">${totalHrs.toFixed(1)}h</div>
          <div class="stat-delta">${_teamEntries.length} entr${_teamEntries.length === 1 ? 'y' : 'ies'}</div>
        </div>
        ${statCards}
      </div>

      ${allPendingIds.length ? `
        <div class="section-card mb-3" id="ts-bulk-bar" style="padding:10px 14px;display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;cursor:pointer;">
            <input type="checkbox" id="ts-select-all-pending" style="width:15px;height:15px;cursor:pointer;" ${_teamSelectedIds.size === allPendingIds.length ? 'checked' : ''}>
            Select all pending (${allPendingIds.length})
          </label>
          <span id="ts-bulk-count" style="font-size:12px;color:var(--text-muted);">${_teamSelectedIds.size} selected</span>
          <div style="margin-left:auto;display:flex;gap:8px;">
            <button class="btn btn--sm btn--secondary" id="ts-bulk-approve" ${_teamSelectedIds.size ? '' : 'disabled'}>Approve Selected</button>
            <button class="btn btn--sm btn--danger" id="ts-bulk-reject" ${_teamSelectedIds.size ? '' : 'disabled'}>Reject Selected</button>
          </div>
        </div>
      ` : ''}

      ${!groups.length
        ? `<div class="section-card"><div class="section-card-body"><p class="empty-state">No submissions for this week.</p></div></div>`
        : groups.map(g => _renderTeamEmployeeGroup(g)).join('')
      }
    `

    mainPanel.querySelectorAll('.ts-approve-entry').forEach(btn =>
      btn.addEventListener('click', () => _openApproveModal(btn.dataset.id))
    )
    mainPanel.querySelectorAll('.ts-reject-entry').forEach(btn =>
      btn.addEventListener('click', () => _openRejectModal(btn.dataset.id))
    )

    const _updateBulkBar = () => {
      const bar = document.getElementById('ts-bulk-bar')
      if (!bar) return
      const count = _teamSelectedIds.size
      document.getElementById('ts-bulk-count').textContent = `${count} selected`
      document.getElementById('ts-bulk-approve').disabled = count === 0
      document.getElementById('ts-bulk-reject').disabled  = count === 0
      document.getElementById('ts-select-all-pending').checked = count === allPendingIds.length
    }

    mainPanel.querySelectorAll('.ts-row-select').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) _teamSelectedIds.add(cb.dataset.id)
        else _teamSelectedIds.delete(cb.dataset.id)
        _updateBulkBar()
      })
    })
    document.getElementById('ts-select-all-pending')?.addEventListener('change', ev => {
      if (ev.target.checked) allPendingIds.forEach(id => _teamSelectedIds.add(id))
      else _teamSelectedIds.clear()
      mainPanel.querySelectorAll('.ts-row-select').forEach(cb => { cb.checked = _teamSelectedIds.has(cb.dataset.id) })
      _updateBulkBar()
    })
    document.getElementById('ts-bulk-approve')?.addEventListener('click', () => _openBulkModal('approve'))
    document.getElementById('ts-bulk-reject')?.addEventListener('click', () => _openBulkModal('reject'))
    mainPanel.querySelectorAll('.ts-acc-header').forEach(header => {
      header.addEventListener('click', () => {
        const bodyId  = header.dataset.target
        const body    = document.getElementById(bodyId)
        const chevron = header.querySelector('.ts-acc-chevron')
        if (!body) return
        const isOpen = body.style.display !== 'none'
        body.style.display  = isOpen ? 'none' : ''
        header.dataset.open = isOpen ? 'false' : 'true'
        if (chevron) chevron.style.transform = isOpen ? 'rotate(-90deg)' : 'rotate(0deg)'
      })
    })
  }

  /* ── Person drill-down: fetch + render person week ────────── */
  async function _loadPersonWeek() {
    const mainPanel = document.getElementById('ts-team-main-panel')
    if (!mainPanel) return
    mainPanel.innerHTML = '<p class="loading-text">Loading…</p>'

    const from = _toISO(_teamPersonWeek)
    const to   = _toISO(_weekEnd(_teamPersonWeek))
    const [{ data, error }, leaveData] = await Promise.all([
      API.getTimesheetEntries(_teamSelEmpObj.id, from, to),
      API.getApprovedLeaveForEmployee(_teamSelEmpObj.id),
    ])
    if (error) { Utils.showToast('Failed to load entries.', 'error'); return }
    _teamPersonEntries = data || []
    _teamPersonLeaves  = leaveData.leaves
    _teamPersonWfhs    = leaveData.wfhs
    _teamPersonClientVisits = leaveData.clientVisits || []
    _renderPersonView()
  }

  function _renderPersonView() {
    const mainPanel = document.getElementById('ts-team-main-panel')
    if (!mainPanel || !_teamSelEmpObj) return

    const emp     = _teamSelEmpObj
    const name    = emp.name || 'Unknown'
    const dept    = emp.department ? emp.department.replace(/_/g, ' ') : ''
    const imgUrl  = emp.profile_image_url || null

    mainPanel.innerHTML = `
      <div class="ts-person-header">
        <div style="display:flex;align-items:center;gap:12px;">
          <div style="width:40px;height:40px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;flex-shrink:0;overflow:hidden;">
            ${imgUrl ? `<img src="${Utils.escapeHtml(imgUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : Utils.getInitials(name)}
          </div>
          <div>
            <div style="font-weight:700;font-size:15px;">${Utils.escapeHtml(name)}</div>
            ${dept ? `<div style="font-size:12px;color:var(--text-muted);text-transform:capitalize;">${Utils.escapeHtml(dept)}</div>` : ''}
          </div>
        </div>
        <div class="ts-sub-tabs" id="ts-person-sub-tabs">
          <button class="ts-sub-tab-btn${_teamPersonTab==='week'?' ts-sub-tab-btn--active':''}" data-ptab="week">Week View</button>
          <button class="ts-sub-tab-btn${_teamPersonTab==='history'?' ts-sub-tab-btn--active':''}" data-ptab="history">History</button>
          <button class="ts-sub-tab-btn${_teamPersonTab==='monthly'?' ts-sub-tab-btn--active':''}" data-ptab="monthly">Monthly Summary</button>
          <button class="ts-sub-tab-btn${_teamPersonTab==='insights'?' ts-sub-tab-btn--active':''}" data-ptab="insights">Insights</button>
        </div>
      </div>
      <div id="ts-person-tab-body"></div>
    `

    mainPanel.querySelectorAll('.ts-sub-tab-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        mainPanel.querySelectorAll('.ts-sub-tab-btn').forEach(b => b.classList.remove('ts-sub-tab-btn--active'))
        btn.classList.add('ts-sub-tab-btn--active')
        _teamPersonTab = btn.dataset.ptab
        await _renderPersonTabBody()
      })
    })

    _renderPersonTabBody()
  }

  async function _renderPersonTabBody() {
    const body = document.getElementById('ts-person-tab-body')
    if (!body) return

    if (_teamPersonTab === 'week') {
      _renderPersonWeekView(body)
    } else if (_teamPersonTab === 'history') {
      body.innerHTML = '<p class="loading-text">Loading history…</p>'
      const from = _toISO((() => { const d = new Date(); d.setMonth(d.getMonth() - 3); return _getMondayOf(d) })())
      const to   = _toISO(new Date())
      const { data } = await API.getTimesheetEntries(_teamSelEmpObj.id, from, to)
      _renderPersonHistory(body, data || [])
    } else if (_teamPersonTab === 'monthly') {
      body.innerHTML = '<p class="loading-text">Loading summary…</p>'
      const from = _toISO((() => { const d = new Date(); d.setMonth(d.getMonth() - 6); return _getMondayOf(d) })())
      const to   = _toISO(new Date())
      if (!_missedTeamMonth) _missedTeamMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
      const ty  = _missedTeamMonth.getFullYear()
      const tm  = _missedTeamMonth.getMonth() + 1
      const tmS = `${ty}-${String(tm).padStart(2,'0')}-01`
      const tmE = `${ty}-${String(tm).padStart(2,'0')}-${new Date(ty, tm, 0).getDate()}`
      const [{ data }, leaveData, { data: mEntries }] = await Promise.all([
        API.getTimesheetEntries(_teamSelEmpObj.id, from, to),
        API.getApprovedLeaveForEmployee(_teamSelEmpObj.id),
        API.getTimesheetEntries(_teamSelEmpObj.id, tmS, tmE),
      ])
      _renderPersonMonthly(body, data || [], leaveData?.leaves || [], mEntries || [])
    } else if (_teamPersonTab === 'insights') {
      await _loadPersonInsights()
    }
  }

  /* ── Person: Week View sub-tab ───────────────────────────── */
  function _renderPersonWeekView(container) {
    const days = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(_teamPersonWeek)
      d.setDate(d.getDate() + i)
      return d
    })

    const weekEntries = _teamPersonEntries

    container.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:16px;">
        <button class="btn btn--ghost btn--sm" id="ts-person-prev">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <span style="font-size:13px;font-weight:600;min-width:180px;text-align:center;">${_weekLabel(_teamPersonWeek)}</span>
        <button class="btn btn--ghost btn--sm" id="ts-person-next">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
        </button>
      </div>
      <div class="ts-day-grid" style="flex:1;">
        ${days.map(d => _renderPersonDayCol(d, weekEntries)).join('')}
      </div>
    `

    container.querySelector('#ts-person-prev')?.addEventListener('click', async () => {
      _teamPersonWeek.setDate(_teamPersonWeek.getDate() - 7)
      await _loadPersonWeek()
    })
    container.querySelector('#ts-person-next')?.addEventListener('click', async () => {
      _teamPersonWeek.setDate(_teamPersonWeek.getDate() + 7)
      await _loadPersonWeek()
    })

    // Approve/Reject inline
    container.querySelectorAll('.ts-person-approve').forEach(btn =>
      btn.addEventListener('click', () => _openApproveModal(btn.dataset.id, true))
    )
    container.querySelectorAll('.ts-person-reject').forEach(btn =>
      btn.addEventListener('click', () => _openRejectModal(btn.dataset.id, true))
    )
  }

  function _renderPersonDayCol(day, weekEntries) {
    const iso        = _toISO(day)
    const today      = _toISO(new Date())
    const dayEntries = weekEntries.filter(e => e.date === iso)
    const isToday    = iso === today
    const dayHours   = dayEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
    const isSunday   = day.getDay() === 0
    const isHoliday  = _isHoliday(iso)

    if ((isSunday || isHoliday) && dayEntries.length === 0) {
      const label = isSunday ? 'Day Off' : 'Holiday'
      const color = isSunday ? 'var(--text-muted)' : '#059669'
      const bg    = isSunday ? 'var(--surface-2,#F9FAFB)' : '#F0FDF4'
      return `
        <div class="ts-col${isToday ? ' ts-col--today' : ''}${isSunday ? ' ts-col--off' : ' ts-col--holiday'}">
          <div class="ts-col-header">
            <div class="ts-col-top">
              <span class="ts-col-weekday">${day.toLocaleDateString('en-IN', { weekday:'short' }).toUpperCase()}</span>
              <span class="ts-col-status-icon"><span style="font-size:9px;font-weight:600;background:${bg};color:${color};border-radius:99px;padding:1px 6px;white-space:nowrap;">${label}</span></span>
            </div>
            <span class="ts-col-date${isToday ? ' ts-col-date--today' : ''}">${day.getDate()}</span>
          </div>
          <div class="ts-col-body" style="align-items:center;justify-content:center;flex:1;">
            <div style="display:flex;flex-direction:column;align-items:center;gap:6px;padding:20px 8px;text-align:center;">
              <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
              <span style="font-size:11px;font-weight:600;color:${color};">${label}</span>
            </div>
          </div>
          <div class="ts-col-footer"><div class="ts-day-action" style="background:${bg};color:${color};border:none;cursor:default;">${label}</div></div>
        </div>
      `
    }

    // Leave / WFH status for this team member on this day.
    // Half-day leaves are treated as normal working days (employee logs the
    // worked half) — only full-day leave is marked here.
    const isFullLeaveDay = _isFullLeaveDay(iso, _teamPersonLeaves)
    const isWfhDay       = !isFullLeaveDay && _isWfhDay(iso, _teamPersonWfhs)
    const leaveName      = isFullLeaveDay ? _getLeaveName(iso, _teamPersonLeaves) : null
    const halfLeaveDay   = !isFullLeaveDay && _isHalfLeaveDay(iso, _teamPersonLeaves)
    const halfLeavePeriod = halfLeaveDay ? _getHalfDayPeriod(iso, _teamPersonLeaves) : null
    const cvDay          = _clientVisitForDay(iso, _teamPersonClientVisits)
    const cvHalf         = cvDay && cvDay.duration_type !== 'full_day'

    const drafts    = dayEntries.filter(e => e.status === 'draft').length
    const submitted = dayEntries.filter(e => e.status === 'submitted').length
    const approved  = dayEntries.filter(e => e.status === 'approved').length
    const rejected  = dayEntries.filter(e => e.status === 'rejected').length

    let headerIcon = ''
    if (dayEntries.length && approved === dayEntries.length) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#1D9E75" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>`
    } else if (submitted > 0 && drafts === 0 && rejected === 0) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`
    } else if (rejected > 0) {
      headerIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#EF4444" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`
    }

    return `
      <div class="ts-col${isToday ? ' ts-col--today' : ''}${isFullLeaveDay ? ' ts-col--leave' : ''}">
        <div class="ts-col-header">
          <div class="ts-col-top">
            <span class="ts-col-weekday">${day.toLocaleDateString('en-IN', { weekday:'short' }).toUpperCase()}</span>
            <span class="ts-col-status-icon">${headerIcon}${halfLeaveDay ? `<span style="font-size:9px;font-weight:600;background:#EEF2FF;color:#6366F1;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;" title="Half-day leave${halfLeavePeriod ? ' — ' + halfLeavePeriod : ''}">½ Leave</span>` : ''}${isWfhDay ? `<span style="font-size:9px;font-weight:600;background:#ECFDF5;color:#059669;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;">WFH</span>` : ''}${cvDay ? `<span style="font-size:9px;font-weight:600;background:#E0F2FE;color:#0369A1;border-radius:99px;padding:1px 6px;margin-left:2px;white-space:nowrap;">Visit</span>` : ''}</span>
          </div>
          <span class="ts-col-date${isToday ? ' ts-col-date--today' : ''}">${day.getDate()}</span>
          ${dayHours > 0 ? `<span class="ts-col-hours">${dayHours.toFixed(1)}h</span>` : ''}
        </div>
        <div class="ts-col-body">
          ${isFullLeaveDay && dayEntries.length === 0 ? `
            <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:20px 8px;text-align:center;flex:1;">
              <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#6366F1" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
              <span style="font-size:11px;font-weight:600;color:#6366F1;">On Leave</span>
              ${leaveName ? `<span style="font-size:10px;color:var(--text-muted);">${Utils.escapeHtml(leaveName)}</span>` : ''}
            </div>
          ` : ''}
          ${cvHalf ? _cvContextBanner(cvDay) : ''}
          ${!isFullLeaveDay || dayEntries.length > 0 ? dayEntries.map(e => _renderPersonCard(e)).join('') : ''}
        </div>
        ${isFullLeaveDay && dayEntries.length === 0 ? `<div class="ts-col-footer"><div class="ts-day-action" style="background:#EEF2FF;color:#6366F1;border:none;cursor:default;">On Leave</div></div>` : ''}
      </div>
    `
  }

  function _renderPersonCard(e) {
    const isInternal = e.work_type === 'internal'
    const projName   = isInternal ? (e.internal_project?.name || 'Internal') : (e.clients?.client_name || null)
    const projCode   = isInternal ? (e.internal_project?.project_code || null) : (e.clients?.project_code || null)
    const entityName = isInternal ? (e.internal_entity?.entity_name || null) : (e.entity?.entity_name || null)
    const desc       = e.work_description || e.task_description || ''
    const lateIcon   = e.is_late ? `<span title="Logged late" style="color:#F59E0B;font-size:11px;">🕐</span>` : ''

    const approveRejectBar = e.status === 'submitted' && _canApproveEmployee(e.employee_id) ? `
      <div class="ts-card-approve-bar">
        <button class="btn btn--xs btn--secondary ts-person-approve" data-id="${e.id}">Approve</button>
        <button class="btn btn--xs btn--danger ts-person-reject" data-id="${e.id}">Reject</button>
      </div>
    ` : ''

    return `
      <div class="ts-card ts-card--${e.status}">
        <div class="ts-card-client">
          ${isInternal ? `<span class="ts-card-type-badge ts-card-type-badge--internal">Internal</span>` : ''}
          ${e.source_client_visit_id ? `<span class="ts-card-type-badge" style="background:#E0F2FE;color:#0369A1;">Client Visit</span>` : ''}
          <span class="ts-card-client-name">${Utils.escapeHtml(projName || '—')}</span>
          ${projCode ? `<span class="ts-card-code">${Utils.escapeHtml(projCode)}</span>` : ''}
          ${lateIcon}
        </div>
        ${entityName ? `<div class="ts-card-entity">${Utils.escapeHtml(entityName)}</div>` : ''}
        ${desc ? `<div class="ts-card-desc" style="white-space:pre-wrap;word-break:break-word;">${Utils.escapeHtml(desc)}</div>` : ''}
        <div class="ts-card-footer">
          <span class="ts-card-hours">${parseFloat(e.hours).toFixed(1)}h</span>
          <span class="badge ${STATUS[e.status]?.cls || 'badge--muted'}">${STATUS[e.status]?.label || e.status}</span>
        </div>
        ${e.rejection_comment ? `
          <div class="ts-card-rejection">
            <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            ${Utils.escapeHtml(e.rejection_comment)}
          </div>
        ` : ''}
        ${e.approval_comment ? `
          <div class="ts-card-rejection" style="background:var(--success-light,#D1FAE5);color:#065F46;border-color:#6EE7B7;">
            <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
            ${Utils.escapeHtml(e.approval_comment)}
          </div>
        ` : ''}
        ${approveRejectBar}
      </div>
    `
  }

  /* ── Person: History sub-tab ─────────────────────────────── */
  function _renderPersonHistory(container, entries) {
    if (!entries.length) {
      container.innerHTML = `<p class="empty-state">No entries in the last 3 months.</p>`
      return
    }

    // Group by ISO week start (Monday)
    const weekMap = {}
    entries.forEach(e => {
      const ws = _toISO(_getMondayOf(new Date(e.date)))
      if (!weekMap[ws]) weekMap[ws] = []
      weekMap[ws].push(e)
    })

    const weeks = Object.keys(weekMap).sort((a, b) => b.localeCompare(a))

    const rowsHtml = weeks.map(ws => {
      const we      = weekMap[ws]
      const wsDate  = new Date(ws + 'T00:00:00')
      const label   = _weekLabel(wsDate)
      const total   = we.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
      const aCount  = we.filter(e => e.status === 'approved').length
      const pCount  = we.filter(e => e.status === 'submitted').length
      const rCount  = we.filter(e => e.status === 'rejected').length
      const dCount  = we.filter(e => e.status === 'draft').length

      const badges = [
        aCount ? `<span class="badge badge--success" style="font-size:10px;">${aCount} approved</span>` : '',
        pCount ? `<span class="badge badge--warning" style="font-size:10px;">${pCount} pending</span>`  : '',
        rCount ? `<span class="badge badge--danger"  style="font-size:10px;">${rCount} rejected</span>` : '',
        dCount ? `<span class="badge badge--muted"   style="font-size:10px;">${dCount} draft</span>`    : '',
      ].filter(Boolean).join('')

      return `
        <div class="ts-history-week-row">
          <div class="ts-history-week-label">${label}</div>
          <div class="ts-history-week-hours">${total.toFixed(1)}h</div>
          <div class="ts-history-badges">${badges}</div>
        </div>
      `
    }).join('')

    container.innerHTML = `
      <div class="section-card">
        <div class="section-card-body" style="padding:0 18px;">
          ${rowsHtml}
        </div>
      </div>
    `
  }

  /* ── Person: Monthly Summary sub-tab ─────────────────────── */
  function _renderPersonMonthly(container, entries, leaves = [], mEntries = []) {
    if (!entries.length) {
      container.innerHTML = `<p class="empty-state">No entries in the last 6 months.</p>`
    }

    // Group by YYYY-MM
    const monthMap = {}
    entries.forEach(e => {
      const ym = e.date.slice(0, 7)
      if (!monthMap[ym]) monthMap[ym] = []
      monthMap[ym].push(e)
    })

    const months = Object.keys(monthMap).sort((a, b) => b.localeCompare(a))

    const cardsHtml = months.map(ym => {
      const me      = monthMap[ym]
      const total   = me.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
      const approved = me.filter(e => e.status === 'approved').reduce((s, e) => s + parseFloat(e.hours || 0), 0)
      const [y, m]  = ym.split('-')
      const monthName = new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-IN', { month:'long', year:'numeric' })

      // Breakdown by project/client
      const projMap = {}
      me.forEach(e => {
        const key = e.work_type === 'internal'
          ? (e.internal_project?.name || 'Internal')
          : (e.clients?.client_name || 'Internal')
        projMap[key] = (projMap[key] || 0) + parseFloat(e.hours || 0)
      })

      const pills = Object.entries(projMap).map(([proj, hrs]) =>
        `<span class="ts-month-proj-pill">${Utils.escapeHtml(proj)}: ${hrs.toFixed(1)}h</span>`
      ).join('')

      return `
        <div class="ts-month-card">
          <div class="ts-month-card-header">
            <div>
              <div class="ts-month-name">${monthName}</div>
              <div class="ts-month-approved">${approved.toFixed(1)}h approved</div>
            </div>
            <div class="ts-month-total">${total.toFixed(1)}h</div>
          </div>
          <div class="ts-month-breakdown">${pills}</div>
        </div>
      `
    }).join('')

    // Missed days section
    if (!_missedTeamMonth) _missedTeamMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    const ty = _missedTeamMonth.getFullYear()
    const tm = _missedTeamMonth.getMonth() + 1
    const missed = _getMissedDays(ty, tm, mEntries, leaves)

    container.innerHTML = `<div id="ts-team-missed-wrap" style="margin-bottom:20px;">${_renderMissedSection(missed, _missedTeamMonth, null, null, true)}</div>` + (entries.length ? cardsHtml : '')

    container.querySelector('.ts-missed-prev')?.addEventListener('click', async () => {
      _missedTeamMonth = new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth() - 1, 1)
      const { data: e2 } = await API.getTimesheetEntries(_teamSelEmpObj.id,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-01`,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-${new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, 0).getDate()}`)
      const wrap = document.getElementById('ts-team-missed-wrap')
      if (wrap) { wrap.innerHTML = _renderMissedSection(_getMissedDays(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, e2||[], leaves), _missedTeamMonth, null, null, true); _bindTeamMissedNav(leaves) }
    })
    container.querySelector('.ts-missed-next')?.addEventListener('click', async () => {
      const next = new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth() + 1, 1)
      if (next > new Date()) return
      _missedTeamMonth = next
      const { data: e2 } = await API.getTimesheetEntries(_teamSelEmpObj.id,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-01`,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-${new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, 0).getDate()}`)
      const wrap = document.getElementById('ts-team-missed-wrap')
      if (wrap) { wrap.innerHTML = _renderMissedSection(_getMissedDays(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, e2||[], leaves), _missedTeamMonth, null, null, true); _bindTeamMissedNav(leaves) }
    })
  }

  function _bindTeamMissedNav(leaves) {
    const wrap = document.getElementById('ts-team-missed-wrap')
    if (!wrap) return
    wrap.querySelector('.ts-missed-prev')?.addEventListener('click', async () => {
      _missedTeamMonth = new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth() - 1, 1)
      const { data: e2 } = await API.getTimesheetEntries(_teamSelEmpObj.id,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-01`,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-${new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, 0).getDate()}`)
      wrap.innerHTML = _renderMissedSection(_getMissedDays(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, e2||[], leaves), _missedTeamMonth, null, null, true)
      _bindTeamMissedNav(leaves)
    })
    wrap.querySelector('.ts-missed-next')?.addEventListener('click', async () => {
      const next = new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth() + 1, 1)
      if (next > new Date()) return
      _missedTeamMonth = next
      const { data: e2 } = await API.getTimesheetEntries(_teamSelEmpObj.id,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-01`,
        `${_missedTeamMonth.getFullYear()}-${String(_missedTeamMonth.getMonth()+1).padStart(2,'0')}-${new Date(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, 0).getDate()}`)
      wrap.innerHTML = _renderMissedSection(_getMissedDays(_missedTeamMonth.getFullYear(), _missedTeamMonth.getMonth()+1, e2||[], leaves), _missedTeamMonth, null, null, true)
      _bindTeamMissedNav(leaves)
    })
  }

  async function _loadPersonInsights() {
    const body = document.getElementById('ts-person-tab-body')
    if (!body || !_teamSelEmpObj) return

    // Destroy existing chart
    if (_personInsightsChart) { try { _personInsightsChart.destroy() } catch(_){} _personInsightsChart = null }

    body.innerHTML = '<p class="loading-text">Loading insights…</p>'

    const emp    = _teamSelEmpObj
    const year   = _insightsPersonMonth.getFullYear()
    const month  = _insightsPersonMonth.getMonth()
    const mStart = new Date(year, month, 1)
    const mEnd   = new Date(year, month + 1, 0)
    const pStart = new Date(year, month - 1, 1)
    const pEnd   = new Date(year, month, 0)
    const mS     = _toISO(mStart)
    const mE     = _toISO(mEnd)
    const pS     = _toISO(pStart)
    const pE     = _toISO(pEnd)

    const monthLabel     = mStart.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
    const isCurrentMonth = year === new Date().getFullYear() && month === new Date().getMonth()

    const [
      { data: entries },
      { data: prevEntries },
      leaveData,
      { data: teamEntries },
      deptRes,
    ] = await Promise.all([
      API.getTimesheetEntries(emp.id, mS, mE),
      API.getTimesheetEntries(emp.id, pS, pE),
      API.getApprovedLeaveForEmployee(emp.id),
      _directReports.length
        ? API.getTeamTimesheetEntries(mS, mE, null, _directReports.map(e => e.id), emp.id, true)
        : Promise.resolve({ data: [] }),
      emp.department ? API.getDeptUtilizationAvg(emp.department, mS, mE) : Promise.resolve({ data: null }),
    ])

    const allLeaves = leaveData?.leaves || []

    // ── Working days & leaves ───────────────────────────────────
    // Expected hours/working days come from the same day-by-day helper My
    // Insights uses — Saturday is a working day, holidays and approved
    // leave (full or half) are excluded. weekdays/leaveDays below are for
    // the "X weekdays − Y leave" annotation text only.
    const weekdays    = _weekdaysInMonth(year, month)
    const leaveDays   = _leaveDaysInMonth(allLeaves, mS, mE)
    const leavesLabel = leaveDays.total === 0 ? '0' : `${leaveDays.total}`

    // ── Hours ───────────────────────────────────────────────────
    // Logged hours = submitted + approved entries only (drafts and rejected
    // are not counted) — matches My Insights and Team Insights.
    const E = entries || []
    const P = prevEntries || []
    const loggedEntries = E.filter(e => ['submitted', 'approved'].includes(e.status))
    const prevLoggedEntries = (P || []).filter(e => ['submitted', 'approved'].includes(e.status))
    const loggedHours   = loggedEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
    const prevLogged    = prevLoggedEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
    const { hours: expectedHours, workingDays } = _expectedHoursInRange(mStart, mEnd, allLeaves)
    const { hours: prevExpected }                = _expectedHoursInRange(pStart, pEnd, allLeaves)
    const utilPct       = expectedHours > 0 ? Math.round((loggedHours / expectedHours) * 100) : 0
    const prevUtil      = prevExpected > 0 ? Math.round((prevLogged / prevExpected) * 100) : 0
    const utilDelta     = utilPct - prevUtil
    const utilColor     = utilPct >= 85 ? '#1D9E75' : utilPct >= 70 ? '#F59E0B' : '#EF4444'

    // ── Time allocation ─────────────────────────────────────────
    const clientHours   = loggedEntries.filter(e => e.work_type === 'client').reduce((s, e) => s + parseFloat(e.hours || 0), 0)
    const internalHours = loggedEntries.filter(e => e.work_type !== 'client').reduce((s, e) => s + parseFloat(e.hours || 0), 0)

    // ── Top entities by effort ───────────────────────────────────
    const hasClientWork = clientHours > 0
    const breakdownMap  = {}
    loggedEntries.forEach(e => {
      let key
      if (e.work_type === 'client') {
        // Group by client entity name; fall back to client name if entity not set
        key = e.entity?.entity_name || e.clients?.client_name || 'Unknown'
      } else {
        // Group by internal project entity; fall back to project name
        key = e.internal_entity?.entity_name || e.internal_project?.name || 'Internal'
      }
      breakdownMap[key] = (breakdownMap[key] || 0) + parseFloat(e.hours || 0)
    })
    const breakdownEntries = Object.entries(breakdownMap).sort((a, b) => b[1] - a[1]).slice(0, 6)
    const breakdownTotal   = breakdownEntries.reduce((s, [, h]) => s + h, 0)

    // ── Submission compliance ────────────────────────────────────
    const submitted  = E.filter(e => ['submitted','approved','rejected'].includes(e.status))
    const onTime     = submitted.filter(e => !e.is_late)
    const compliance = submitted.length ? Math.round((onTime.length / submitted.length) * 100) : null

    // ── Team average utilization ─────────────────────────────────
    const T = teamEntries || []
    const teamEmpMap = {}
    T.forEach(e => {
      if (!teamEmpMap[e.employee_id]) teamEmpMap[e.employee_id] = 0
      teamEmpMap[e.employee_id] += parseFloat(e.hours || 0)
    })
    _directReports.forEach(dr => { if (!teamEmpMap[dr.id]) teamEmpMap[dr.id] = 0 })
    const teamUtils = Object.values(teamEmpMap).map(h => expectedHours > 0 ? Math.min(Math.round((h / expectedHours) * 100), 150) : 0)
    const teamAvg   = teamUtils.length ? Math.round(teamUtils.reduce((s, u) => s + u, 0) / teamUtils.length) : null
    const deptAvg   = typeof deptRes?.data === 'number' ? Math.round(deptRes.data) : null

    // ── Attention flags ──────────────────────────────────────────
    const flags = []
    if (loggedHours === 0 && !isCurrentMonth) flags.push({ icon: '🔴', msg: 'No hours logged this month.' })
    else if (utilPct < 70 && expectedHours > 0) flags.push({ icon: '🟡', msg: `Underutilized — ${utilPct}% utilization (below 70% threshold).` })
    if (utilPct > 105 && expectedHours > 0) flags.push({ icon: '🟠', msg: `Overloaded — ${utilPct}% utilization exceeds capacity.` })
    if (utilDelta < -20 && prevUtil > 0) flags.push({ icon: '🟡', msg: `Utilization dropped ${Math.abs(utilDelta)} points vs last month.` })
    if (hasClientWork && breakdownEntries.length > 0 && (breakdownEntries[0][1] / clientHours) > 0.75)
      flags.push({ icon: '🔵', msg: `Single client (${breakdownEntries[0][0]}) consuming ${Math.round(breakdownEntries[0][1]/clientHours*100)}% of client hours.` })
    if (compliance !== null && compliance < 70 && submitted.length >= 5)
      flags.push({ icon: '🟡', msg: `Low submission compliance — ${compliance}% of entries submitted on time.` })

    // ── Render ───────────────────────────────────────────────────
    const flagsHtml = flags.length
      ? flags.map(f => `<div style="display:flex;align-items:flex-start;gap:8px;padding:8px 0;border-bottom:1px solid var(--border);font-size:13px;"><span>${f.icon}</span><span>${Utils.escapeHtml(f.msg)}</span></div>`).join('')
      : `<div style="display:flex;align-items:center;gap:8px;font-size:13px;color:#1D9E75;"><span>✓</span><span>No concerns this month.</span></div>`

    const breakdownBars = breakdownEntries.map(([name, hrs], i) => {
      const pct = breakdownTotal > 0 ? Math.round((hrs / breakdownTotal) * 100) : 0
      return `
        <div style="margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
            <span style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:60%;">${Utils.escapeHtml(name)}</span>
            <span style="color:var(--text-muted);flex-shrink:0;">${hrs.toFixed(1)}h &nbsp; ${pct}%</span>
          </div>
          <div style="height:6px;background:var(--surface);border-radius:99px;overflow:hidden;">
            <div style="height:100%;width:${pct}%;background:${CHART_COLORS[i % CHART_COLORS.length]};border-radius:99px;transition:width .4s;"></div>
          </div>
        </div>`
    }).join('')

    const benchBar = (label, pct, color, bold = false) => pct === null ? '' : `
      <div style="margin-bottom:10px;">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
          <span style="${bold ? 'font-weight:700;' : ''}color:var(--text);">${label}</span>
          <span style="${bold ? 'font-weight:700;' : ''}color:var(--text);">${pct}%</span>
        </div>
        <div style="height:6px;background:var(--surface);border-radius:99px;overflow:hidden;">
          <div style="height:100%;width:${Math.min(pct, 100)}%;background:${color};border-radius:99px;"></div>
        </div>
      </div>`

    const capacityGap  = loggedHours - expectedHours
    const gapColor     = capacityGap >= 0 ? '#EF4444' : '#1D9E75'
    const gapLabel     = capacityGap >= 0 ? `+${capacityGap.toFixed(1)}h over capacity` : `${Math.abs(capacityGap).toFixed(1)}h available capacity`

    body.innerHTML = `
      <div style="padding:20px;">

        <!-- Month selector -->
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;">
          <div>
            <div style="font-size:15px;font-weight:700;">Employee Overview</div>
            <div style="font-size:12px;color:var(--text-muted);">${monthLabel}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <button class="btn btn--ghost btn--sm" id="pi-prev">
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
            </button>
            <span style="font-size:13px;font-weight:600;min-width:110px;text-align:center;">${monthLabel}</span>
            <button class="btn btn--ghost btn--sm" id="pi-next" ${isCurrentMonth ? 'disabled' : ''}>
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
          </div>
        </div>

        <!-- KPI row -->
        <div style="display:grid;grid-template-columns:repeat(4,1fr) 1.4fr;gap:12px;margin-bottom:20px;">
          <div class="section-card" style="padding:16px;">
            <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:6px;">Working Days</div>
            <div style="font-size:26px;font-weight:800;color:var(--text);">${workingDays}</div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${weekdays} weekdays − ${leaveDays.total} leave</div>
          </div>
          <div class="section-card" style="padding:16px;">
            <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:6px;">Leaves Taken</div>
            <div style="font-size:26px;font-weight:800;color:var(--text);">${leavesLabel}</div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">days approved</div>
          </div>
          <div class="section-card" style="padding:16px;">
            <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:6px;">Expected Hours</div>
            <div style="font-size:26px;font-weight:800;color:var(--text);">${expectedHours}h</div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${workingDays} days × 9h</div>
          </div>
          <div class="section-card" style="padding:16px;">
            <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:6px;">Logged Hours</div>
            <div style="font-size:26px;font-weight:800;color:var(--text);">${loggedHours.toFixed(1)}h</div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">recorded</div>
          </div>
          <div class="section-card" style="padding:16px;background:${utilColor};border-color:${utilColor};">
            <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:rgba(255,255,255,.75);margin-bottom:6px;">Utilization</div>
            <div style="font-size:32px;font-weight:800;color:#fff;">${utilPct}%</div>
            <div style="margin-top:4px;">${(() => {
              const d = utilDelta
              if (prevUtil === 0) return '<span style="font-size:11px;color:rgba(255,255,255,.75);">No prior data</span>'
              return `<span style="font-size:11px;color:rgba(255,255,255,.85);">${d > 0 ? '▲' : d < 0 ? '▼' : '='} ${Math.abs(d)}% vs last month</span>`
            })()}</div>
          </div>
        </div>

        <!-- Attention Required -->
        <div class="section-card" style="padding:16px;margin-bottom:20px;">
          <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:10px;">Attention Required</div>
          ${flagsHtml}
        </div>

        <!-- Time Allocation + Top Clients/Projects -->
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px;">
          <div class="section-card" style="padding:16px;">
            <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:4px;">Time Allocation</div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:14px;">How hours are distributed</div>
            ${loggedHours > 0 ? `
              <div style="display:flex;align-items:center;gap:20px;">
                <div style="position:relative;width:100px;height:100px;flex-shrink:0;">
                  <canvas id="pi-donut" width="100" height="100"></canvas>
                </div>
                <div style="flex:1;">
                  <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
                    <div style="width:10px;height:10px;border-radius:50%;background:#0F4799;flex-shrink:0;"></div>
                    <div style="flex:1;font-size:12px;">Client Work</div>
                    <div style="font-size:12px;font-weight:600;">${loggedHours > 0 ? Math.round(clientHours/loggedHours*100) : 0}%</div>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <div style="width:10px;height:10px;border-radius:50%;background:#1D9E75;flex-shrink:0;"></div>
                    <div style="flex:1;font-size:12px;">Internal Work</div>
                    <div style="font-size:12px;font-weight:600;">${loggedHours > 0 ? Math.round(internalHours/loggedHours*100) : 0}%</div>
                  </div>
                </div>
              </div>` : `<p style="font-size:13px;color:var(--text-muted);text-align:center;padding:20px 0;">No entries this month.</p>`}
          </div>
          <div class="section-card" style="padding:16px;">
            <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:4px;">Top Entities by Effort</div>
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:14px;">Hours logged per entity</div>
            ${breakdownEntries.length ? breakdownBars : `<p style="font-size:13px;color:var(--text-muted);text-align:center;padding:20px 0;">No data for this period.</p>`}
          </div>
        </div>

        <!-- Team Context -->
        <div class="section-card" style="padding:16px;">
          <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted);margin-bottom:4px;">Team Context</div>
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:14px;">Utilization comparison</div>
          <div style="max-width:480px;">
            ${benchBar(Utils.escapeHtml(emp.name || 'Employee'), utilPct, utilColor, true)}
            ${teamAvg !== null ? benchBar('Team Avg', teamAvg, '#94A3B8') : ''}
            ${deptAvg !== null ? benchBar('Dept Avg', deptAvg, '#CBD5E1') : ''}
            ${teamAvg === null && deptAvg === null ? '<p style="font-size:13px;color:var(--text-muted);">No benchmark data available.</p>' : ''}
          </div>
        </div>

      </div>
    `

    // Render donut chart
    if (loggedHours > 0) {
      const ctx = document.getElementById('pi-donut')
      if (ctx) {
        _personInsightsChart = new Chart(ctx, {
          type: 'doughnut',
          data: {
            labels: ['Client Work', 'Internal Work'],
            datasets: [{ data: [clientHours, internalHours], backgroundColor: ['#0F4799', '#1D9E75'], borderWidth: 2, borderColor: '#fff' }]
          },
          options: { responsive: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: ctx => ` ${ctx.parsed.toFixed(1)}h` } } }, cutout: '65%' }
        })
      }
    }

    // Month navigation
    document.getElementById('pi-prev')?.addEventListener('click', () => {
      _insightsPersonMonth = new Date(_insightsPersonMonth.getFullYear(), _insightsPersonMonth.getMonth() - 1, 1)
      _loadPersonInsights()
    })
    document.getElementById('pi-next')?.addEventListener('click', () => {
      const now = new Date()
      const nextMonth = new Date(_insightsPersonMonth.getFullYear(), _insightsPersonMonth.getMonth() + 1, 1)
      if (nextMonth <= new Date(now.getFullYear(), now.getMonth(), 1)) {
        _insightsPersonMonth = nextMonth
        _loadPersonInsights()
      }
    })
  }

  function _renderTeamEmployeeGroup({ emp, entries }) {
    const empId  = emp?.id || Math.random().toString(36).slice(2)
    const name   = emp?.name || 'Unknown'
    const dept   = emp?.department ? emp.department.replace(/_/g, ' ') : ''
    const total  = entries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
    const imgUrl = emp?.profile_image_url || null

    const pending   = entries.filter(e => e.status === 'submitted').length
    const approved  = entries.filter(e => e.status === 'approved').length
    const rejected  = entries.filter(e => e.status === 'rejected').length
    const bodyId    = `ts-emp-body-${empId}`

    const summaryBadges = [
      `<span style="font-weight:700;font-size:13px;color:var(--primary);">${total.toFixed(1)}h</span>`,
      pending  ? `<span class="badge badge--warning" style="font-size:11px;">${pending} pending</span>`   : '',
      approved ? `<span class="badge badge--success" style="font-size:11px;">${approved} approved</span>` : '',
      rejected ? `<span class="badge badge--danger"  style="font-size:11px;">${rejected} rejected</span>` : '',
    ].filter(Boolean).join('')

    const rows = entries.map(e => {
      const desc       = e.work_description || e.task_description || '—'
      const isInternal = e.work_type === 'internal'
      const projName   = isInternal ? (e.internal_project?.name || '—') : (e.clients?.client_name || '—')
      const projCode   = isInternal ? (e.internal_project?.project_code || '') : (e.clients?.project_code || '')
      const areaName   = isInternal ? (e.internal_entity?.entity_name || '') : (e.entity?.entity_name || '')
      const lateFlag   = e.is_late ? `<span title="Logged late" style="margin-left:4px;font-size:11px;">🕐</span>` : ''

      const selectable = e.status === 'submitted' && _canApproveEmployee(e.employee_id)

      return `
        <tr style="vertical-align:top;">
          <td style="padding-top:14px;">
            ${selectable ? `<input type="checkbox" class="ts-row-select" data-id="${e.id}" style="width:15px;height:15px;cursor:pointer;" ${_teamSelectedIds.has(e.id) ? 'checked' : ''}>` : ''}
          </td>
          <td style="white-space:nowrap;font-size:12px;color:var(--text-muted);padding-top:14px;">${Utils.formatDate(e.date)}</td>
          <td style="padding-top:14px;">
            ${isInternal
              ? `<span class="ts-card-type-badge ts-card-type-badge--internal" style="margin-right:4px;">Internal</span>`
              : `<span class="ts-card-type-badge ts-card-type-badge--client" style="margin-right:4px;">Client</span>`
            }
            <span style="font-weight:500;">${Utils.escapeHtml(projName)}</span>
            ${projCode ? `<span class="badge-code" style="margin-left:4px;">${Utils.escapeHtml(projCode)}</span>` : ''}
            ${lateFlag}
            ${areaName ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${Utils.escapeHtml(areaName)}</div>` : ''}
          </td>
          <td style="padding-top:14px;">
            <div style="font-size:12px;white-space:pre-wrap;word-break:break-word;line-height:1.6;">${Utils.escapeHtml(desc)}</div>
          </td>
          <td style="text-align:right;font-weight:700;white-space:nowrap;padding-top:14px;">${parseFloat(e.hours).toFixed(1)}h</td>
          <td style="padding-top:14px;">
            ${_statusBadge(e.status)}
            ${e.submitted_at ? `<div style="font-size:11px;color:var(--text-muted);margin-top:4px;">Submitted ${Utils.formatDateTime(e.submitted_at)}</div>` : ''}
            ${e.acted_at && e.approver?.name ? `<div style="font-size:11px;color:var(--text-muted);">${e.status === 'approved' ? 'Approved' : 'Rejected'} by ${Utils.escapeHtml(e.approver.name)} · ${Utils.formatDateTime(e.acted_at)}</div>` : ''}
          </td>
          <td style="white-space:nowrap;padding-top:14px;">
            ${e.status === 'submitted' && _canApproveEmployee(e.employee_id) ? `
              <button class="btn btn--xs btn--secondary ts-approve-entry" data-id="${e.id}" style="margin-right:4px;">Approve</button>
              <button class="btn btn--xs btn--danger ts-reject-entry"  data-id="${e.id}">Reject</button>
            ` : e.status === 'rejected' && e.rejection_comment ? `
              <span style="font-size:11px;color:var(--text-muted);white-space:pre-wrap;word-break:break-word;display:block;">↳ ${Utils.escapeHtml(e.rejection_comment)}</span>
            ` : e.status === 'approved' && e.approval_comment ? `
              <span style="font-size:11px;color:#065F46;white-space:pre-wrap;word-break:break-word;display:block;">✓ ${Utils.escapeHtml(e.approval_comment)}</span>
            ` : ''}
          </td>
        </tr>
      `
    }).join('')

    return `
      <div class="section-card mb-3">
        <div class="section-card-header ts-acc-header"
             data-target="${bodyId}"
             data-open="true"
             style="display:flex;align-items:center;justify-content:space-between;cursor:pointer;user-select:none;">
          <div style="display:flex;align-items:center;gap:10px;">
            <div style="width:34px;height:34px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;flex-shrink:0;overflow:hidden;">${imgUrl ? `<img src="${Utils.escapeHtml(imgUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : Utils.getInitials(name)}</div>
            <div>
              <div style="font-weight:600;font-size:14px;">${Utils.escapeHtml(name)}</div>
              ${dept ? `<div style="font-size:11px;color:var(--text-muted);text-transform:capitalize;">${Utils.escapeHtml(dept)}</div>` : ''}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            <div style="display:flex;align-items:center;gap:6px;">${summaryBadges}</div>
            <svg class="ts-acc-chevron" xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="color:var(--text-muted);transition:transform 0.2s ease;flex-shrink:0;"><polyline points="6 9 12 15 18 9"/></svg>
          </div>
        </div>
        <div class="section-card-body" id="${bodyId}" style="padding:0;">
          <table class="data-table">
            <thead>
              <tr>
                <th></th>
                <th>Date</th>
                <th>Project</th>
                <th>Description</th>
                <th style="text-align:right;">Hours</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    `
  }

  /* ══════════════════════════════════════════════════════════
     INSIGHTS TAB
  ══════════════════════════════════════════════════════════ */
  async function _loadInsightsTab() {
    const content = document.getElementById('ts-content')
    if (content) content.innerHTML = '<p class="loading-text">Loading insights…</p>'

    const now            = new Date()
    const threeMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 2, 1)

    // Fetch 3 months of entries up-front — all period options slice from this
    const { data: raw3m } = await API.getTimesheetEntries(_user.id, _toISO(threeMonthsAgo), _toISO(now))
    const allEntries = raw3m || []

    if (!content) return

    const canSeeTeam = _insightsTeam.length > 0

    content.innerHTML = `
      <div class="ts-insights-root">
        <div class="ts-insights-tabs">
          <button class="ts-insights-tab ts-insights-tab--active" data-itab="mine">My Insights</button>
          ${canSeeTeam ? '<button class="ts-insights-tab" data-itab="team">Team\'s Insights</button>' : ''}
        </div>

        <div id="ts-insights-mine" class="ts-insights-panel">
          <div class="ts-insights-filters">
            <span class="ts-insights-filter-label">Period:</span>
            <button class="ts-insights-filter-btn ts-insights-filter-btn--active" data-period="this-month">This Month</button>
            <button class="ts-insights-filter-btn" data-period="last-month">Last Month</button>
            <button class="ts-insights-filter-btn" data-period="last-3-months">Last 3 Months</button>
            <button class="ts-insights-filter-btn" data-period="custom">Custom</button>
            <div id="ts-insights-custom-picker" style="display:none;display:none;align-items:center;gap:6px;flex-wrap:wrap;">
              <input type="month" id="ts-insights-from-month" class="ts-insights-month-input">
              <span style="font-size:12px;color:var(--text-muted);">to</span>
              <input type="month" id="ts-insights-to-month" class="ts-insights-month-input">
              <button id="ts-insights-apply-btn" class="ts-insights-filter-btn ts-insights-filter-btn--active" style="margin-left:2px;">Apply</button>
            </div>
          </div>
          <div id="ts-insights-mine-body"></div>
        </div>

        ${canSeeTeam ? `
        <div id="ts-insights-team" class="ts-insights-panel" style="display:none;">
          <div class="ts-insights-filters" style="margin-bottom:12px;flex-wrap:wrap;gap:10px;align-items:center;">
            <div class="ts-member-dropdown-wrap" style="position:relative;">
              <button id="ts-member-trigger" class="ts-member-trigger" type="button">
                <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                <span id="ts-member-trigger-label">All members</span>
                <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="margin-left:auto;"><polyline points="6 9 12 15 18 9"/></svg>
              </button>
              <div id="ts-member-dropdown" class="ts-member-dropdown" style="display:none;">
                <div style="padding:8px 10px 6px;">
                  <input type="search" id="ts-insights-member-search" class="ts-insights-member-search" placeholder="Search member…" autocomplete="off">
                </div>
                <div style="padding:4px 10px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--border);">
                  <button id="ts-member-select-all" style="font-size:11px;color:#0F4799;background:none;border:none;cursor:pointer;padding:0;font-family:inherit;">Select all</button>
                  <button id="ts-member-clear-all" style="font-size:11px;color:var(--text-muted);background:none;border:none;cursor:pointer;padding:0;font-family:inherit;">Clear</button>
                </div>
                <div id="ts-insights-members-list" style="max-height:220px;overflow-y:auto;padding:4px 0;"></div>
              </div>
            </div>
            <div class="ts-insights-filters" style="margin:0;padding:0;flex:1;">
              <span class="ts-insights-filter-label">Period:</span>
              <button class="ts-insights-team-filter ts-insights-filter-btn ts-insights-filter-btn--active" data-tperiod="this-month">This Month</button>
              <button class="ts-insights-team-filter ts-insights-filter-btn" data-tperiod="last-month">Last Month</button>
              <button class="ts-insights-team-filter ts-insights-filter-btn" data-tperiod="last-3-months">Last 3 Months</button>
              <button class="ts-insights-team-filter ts-insights-filter-btn" data-tperiod="custom">Custom</button>
              <div id="ts-insights-team-picker" style="display:none;align-items:center;gap:6px;flex-wrap:wrap;">
                <input type="month" id="ts-insights-team-from" class="ts-insights-month-input">
                <span style="font-size:12px;color:var(--text-muted);">to</span>
                <input type="month" id="ts-insights-team-to" class="ts-insights-month-input">
                <button id="ts-insights-team-apply" class="ts-insights-filter-btn ts-insights-filter-btn--active" style="margin-left:2px;">Apply</button>
              </div>
            </div>
            ${_insightsTeam.length > 0 ? `
            <button id="ts-team-export-btn" class="btn btn--ghost btn--sm" type="button" style="flex-shrink:0;margin-left:auto;display:inline-flex;align-items:center;gap:6px;" title="Download the selected members' numbers for the chosen period as an Excel file">
              <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              Export
            </button>` : ''}
          </div>
          <div id="ts-insights-team-body" style="margin-top:4px;"><p class="loading-text">Loading team data…</p></div>
        </div>
        ` : ''}
      </div>
    `

    // Sub-tab switching
    let _teamDataLoaded = false
    let _teamAllEntries = {}  // keyed by employee id
    let _teamExport     = null // numbers behind the last render, read by the Excel export
    let _teamLeave      = []   // approved + pending leave for the loaded range, all members
    let _teamSelectedIds = new Set(_insightsTeam.map(dr => dr.id))
    let _teamPeriod = 'this-month'
    let _teamCustomFrom = null
    let _teamCustomTo   = null

    async function _loadTeamData(fromISO, toISO) {
      const [results, leaveRes] = await Promise.all([
        Promise.all(
          _insightsTeam.map(dr => API.getTimesheetEntries(dr.id, fromISO, toISO).then(r => ({ id: dr.id, entries: r.data || [] })))
        ),
        API.getLeaveForEmployeesInRange(_insightsTeam.map(dr => dr.id), fromISO, toISO),
      ])
      results.forEach(({ id, entries }) => { _teamAllEntries[id] = entries })
      _teamLeave = leaveRes.data || []
    }

    content.querySelectorAll('.ts-insights-tab').forEach(btn => {
      btn.addEventListener('click', async () => {
        content.querySelectorAll('.ts-insights-tab').forEach(b => b.classList.remove('ts-insights-tab--active'))
        btn.classList.add('ts-insights-tab--active')
        const tab = btn.dataset.itab
        const mine = document.getElementById('ts-insights-mine')
        const team = document.getElementById('ts-insights-team')
        if (mine) mine.style.display = tab === 'mine' ? '' : 'none'
        if (team) team.style.display = tab === 'team' ? '' : 'none'
        if (tab === 'team' && !_teamDataLoaded) {
          _teamDataLoaded = true
          try {
            const t3ago = new Date(now.getFullYear(), now.getMonth() - 2, 1)
            await _loadTeamData(_toISO(t3ago), _toISO(now))
            _initTeamPanel()
            _renderTeamInsights(_teamPeriod, _teamSelectedIds)
          } catch (err) {
            const body = document.getElementById('ts-insights-team-body')
            if (body) body.innerHTML = `<p style="font-size:13px;color:#DC2626;padding:24px;">Error loading team insights: ${Utils.escapeHtml(String(err?.message || err))}</p>`
            console.error('Team insights error:', err)
            _teamDataLoaded = false
          }
        }
      })
    })

    function _updateTriggerLabel() {
      const lbl = document.getElementById('ts-member-trigger-label')
      if (!lbl) return
      const total = _insightsTeam.length
      const sel   = _teamSelectedIds.size
      lbl.textContent = sel === total ? 'All members' : sel === 1
        ? (_insightsTeam.find(d => _teamSelectedIds.has(d.id))?.name || '1 member')
        : `${sel} members`
    }

    function _initTeamPanel() {
      const membersList = document.getElementById('ts-insights-members-list')
      if (!membersList) return

      document.getElementById('ts-team-export-btn')?.addEventListener('click', _exportTeamInsights)

      const _saBtn = document.getElementById('ts-member-select-all')

      function _buildMemberRows(filter = '') {
        const q = filter.toLowerCase()
        const filtered = _insightsTeam.filter(dr => !q || (dr.name || '').toLowerCase().includes(q))
        membersList.innerHTML = filtered.map(dr => {
          const checked = _teamSelectedIds.has(dr.id)
          const dept    = dr.department ? dr.department.replace(/_/g, ' ') : ''
          const img     = dr.profile_image_url
            ? `<img src="${Utils.escapeHtml(dr.profile_image_url)}" style="width:28px;height:28px;border-radius:50%;object-fit:cover;flex-shrink:0;" alt="">`
            : `<span style="width:28px;height:28px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex-shrink:0;">${Utils.escapeHtml(Utils.getInitials(dr.name || '?'))}</span>`
          return `
            <div class="ts-member-row${checked ? ' ts-member-row--on' : ''}" data-id="${Utils.escapeHtml(dr.id)}" style="display:flex;align-items:center;gap:9px;padding:6px 12px;cursor:pointer;">
              <div class="ts-member-row-check" style="width:16px;height:16px;border-radius:4px;border:1.5px solid ${checked ? '#0F4799' : 'var(--border)'};background:${checked ? '#0F4799' : 'transparent'};display:flex;align-items:center;justify-content:center;flex-shrink:0;transition:all .12s;">
                ${checked ? '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.5"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
              </div>
              ${img}
              <div style="min-width:0;">
                <div style="font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${Utils.escapeHtml(dr.name || 'Unknown')}</div>
                ${dept ? `<div style="font-size:11px;color:var(--text-muted);text-transform:capitalize;">${Utils.escapeHtml(dept)}</div>` : ''}
              </div>
            </div>`
        }).join('')

        membersList.querySelectorAll('.ts-member-row').forEach(row => {
          row.addEventListener('mouseenter', () => { if (!row.classList.contains('ts-member-row--on')) row.style.background = 'var(--surface,var(--bg))' })
          row.addEventListener('mouseleave', () => { row.style.background = '' })
          row.addEventListener('click', () => {
            const id = row.dataset.id
            if (_teamSelectedIds.has(id)) {
              _teamSelectedIds.delete(id)
            } else {
              _teamSelectedIds.add(id)
            }
            _updateTriggerLabel()
            if (typeof _updateSelectAllLabel === 'function') _updateSelectAllLabel()
            _buildMemberRows(document.getElementById('ts-insights-member-search')?.value || '')
            if (_teamSelectedIds.size > 0) {
              _renderTeamInsights(_teamPeriod, _teamSelectedIds, _teamCustomFrom, _teamCustomTo)
            } else {
              const body = document.getElementById('ts-insights-team-body')
              if (body) body.innerHTML = '<p style="font-size:13px;color:var(--text-muted);text-align:center;padding:48px 0;">Select at least one member to view insights.</p>'
            }
          })
        })
      }

      _buildMemberRows()
      _updateTriggerLabel()
      _updateSelectAllLabel()

      // Dropdown open/close
      const trigger  = document.getElementById('ts-member-trigger')
      const dropdown = document.getElementById('ts-member-dropdown')
      if (trigger && dropdown) {
        trigger.addEventListener('click', (e) => {
          e.stopPropagation()
          const open = dropdown.style.display !== 'none'
          dropdown.style.display = open ? 'none' : 'block'
          if (!open) document.getElementById('ts-insights-member-search')?.focus()
        })
        document.addEventListener('click', (e) => {
          if (!dropdown.contains(e.target) && e.target !== trigger) dropdown.style.display = 'none'
        }, { capture: true })
      }

      function _updateSelectAllLabel() {
        if (!_saBtn) return
        const allSelected = _insightsTeam.every(dr => _teamSelectedIds.has(dr.id))
        _saBtn.textContent = allSelected ? 'Deselect all' : 'Select all'
        _saBtn.style.color = allSelected ? '#DC2626' : '#0F4799'
      }
      _saBtn?.addEventListener('click', () => {
        const allSelected = _insightsTeam.every(dr => _teamSelectedIds.has(dr.id))
        if (allSelected) {
          _teamSelectedIds.clear()
        } else {
          _insightsTeam.forEach(dr => _teamSelectedIds.add(dr.id))
        }
        _updateTriggerLabel()
        _updateSelectAllLabel()
        _buildMemberRows(document.getElementById('ts-insights-member-search')?.value || '')
        if (_teamSelectedIds.size > 0) _renderTeamInsights(_teamPeriod, _teamSelectedIds, _teamCustomFrom, _teamCustomTo)
        else {
          const body = document.getElementById('ts-insights-team-body')
          if (body) body.innerHTML = '<p style="font-size:13px;color:var(--text-muted);text-align:center;padding:48px 0;">Select at least one member to view insights.</p>'
        }
      })
      document.getElementById('ts-member-clear-all')?.addEventListener('click', () => {
        _teamSelectedIds.clear()
        _updateTriggerLabel()
        _updateSelectAllLabel()
        _buildMemberRows(document.getElementById('ts-insights-member-search')?.value || '')
        const body = document.getElementById('ts-insights-team-body')
        if (body) body.innerHTML = '<p style="font-size:13px;color:var(--text-muted);text-align:center;padding:48px 0;">Select at least one member to view insights.</p>'
      })

      const searchEl = document.getElementById('ts-insights-member-search')
      if (searchEl) searchEl.addEventListener('input', () => _buildMemberRows(searchEl.value))

      content.querySelectorAll('.ts-insights-team-filter').forEach(btn => {
        btn.addEventListener('click', () => {
          const picker = document.getElementById('ts-insights-team-picker')
          if (btn.dataset.tperiod === 'custom') {
            content.querySelectorAll('.ts-insights-team-filter').forEach(b => b.classList.remove('ts-insights-filter-btn--active'))
            btn.classList.add('ts-insights-filter-btn--active')
            if (picker) picker.style.display = 'flex'
            return
          }
          if (picker) picker.style.display = 'none'
          content.querySelectorAll('.ts-insights-team-filter').forEach(b => b.classList.remove('ts-insights-filter-btn--active'))
          btn.classList.add('ts-insights-filter-btn--active')
          _teamPeriod = btn.dataset.tperiod
          _teamCustomFrom = null; _teamCustomTo = null
          _renderTeamInsights(_teamPeriod, _teamSelectedIds)
        })
      })

      const teamApply = document.getElementById('ts-insights-team-apply')
      if (teamApply) {
        teamApply.addEventListener('click', async () => {
          const fv = document.getElementById('ts-insights-team-from')?.value
          const tv = document.getElementById('ts-insights-team-to')?.value
          if (!fv || !tv || fv > tv) return
          const body = document.getElementById('ts-insights-team-body')
          if (body) body.innerHTML = '<p class="loading-text">Loading…</p>'
          const fromISO = fv + '-01'
          const [yr, mo] = tv.split('-').map(Number)
          const toISO    = _toISO(new Date(yr, mo, 0))
          await _loadTeamData(fromISO, toISO)
          _teamPeriod = 'custom'
          _teamCustomFrom = new Date(fromISO)
          _teamCustomTo   = new Date(yr, mo, 0)
          _renderTeamInsights('custom', _teamSelectedIds, _teamCustomFrom, _teamCustomTo)
        })
      }
    }

    // Downloads a branded workbook of what Team's Insights is showing right now — same
    // members, same period, same numbers (read from _teamExport, never recomputed).
    async function _exportTeamInsights() {
      const x = _teamExport
      if (!x) { Utils.showToast('Team insights are still loading — try again in a moment.', 'error'); return }
      const btn   = document.getElementById('ts-team-export-btn')
      const label = btn ? btn.innerHTML : ''
      if (btn) { btn.disabled = true; btn.textContent = 'Preparing…' }
      try {
        const ExcelJS = await _loadExcelJS()
        const wb = _buildTeamExportWorkbook(ExcelJS, x, {
          todayISO: _toISO(new Date()), lockDays: _editLockDays(), isHoliday: _isHoliday,
          deptLabel: Utils.getDeptLabel, generatedBy: _user.name || '',
          stamp: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
        })
        const buffer = await wb.xlsx.writeBuffer()
        _downloadBlob(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `team-timesheet-insights_${x.fromISO}_to_${x.toISO}.xlsx`)
        Utils.showToast(`Exported ${x.memberStats.length} member${x.memberStats.length !== 1 ? 's' : ''}.`, 'success')
      } catch (err) {
        console.error('Team insights export failed:', err)
        Utils.showToast('Export failed: ' + (err?.message || err), 'error')
      } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = label }
      }
    }

    function _renderTeamInsights(period, selectedIds, customFrom, customTo) {
      _insightsCharts.forEach(c => { try { c.destroy() } catch (_) {} })
      _insightsCharts = []

      const today = new Date()
      let fromDate, toDate

      if (period === 'this-month') {
        fromDate = new Date(today.getFullYear(), today.getMonth(), 1); toDate = today
      } else if (period === 'last-month') {
        fromDate = new Date(today.getFullYear(), today.getMonth() - 1, 1)
        toDate   = new Date(today.getFullYear(), today.getMonth(), 0)
      } else if (period === 'custom') {
        fromDate = customFrom; toDate = customTo
      } else {
        fromDate = new Date(today.getFullYear(), today.getMonth() - 2, 1); toDate = today
      }

      const fromISO = _toISO(fromDate)
      const toISO   = _toISO(toDate)

      const selectedMembers = _insightsTeam.filter(dr => selectedIds.has(dr.id))
      const body = document.getElementById('ts-insights-team-body')
      if (!body) return

      // ── Per-member stats ──────────────────────────────────
      const memberStats = selectedMembers.map(dr => {
        const drEntries = (_teamAllEntries[dr.id] || []).filter(e => e.date >= fromISO && e.date <= toISO)

        const joinDate   = dr.joining_date ? new Date(dr.joining_date + 'T00:00:00') : null
        const effFrom    = joinDate && joinDate > fromDate ? joinDate : fromDate
        const effFromISO = _toISO(effFrom)
        const teamCutoff = new Date(today)
        teamCutoff.setDate(teamCutoff.getDate() - _editLockDays())
        teamCutoff.setHours(23, 59, 59, 999)
        // Logged hours and dates only count from effective start — same window as expected
        // Logged hours = submitted + approved entries (drafts and rejected are not counted).
        const activeEntries = drEntries.filter(e => e.date >= effFromISO && ['submitted', 'approved'].includes(e.status))
        const logged = activeEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
        const loggedDates = new Set(activeEntries.map(e => e.date))
        const drLeaves = _teamLeave.filter(l => l.employee_id === dr.id)
        let expected = 0, wdCount = 0, unfilled = 0
        const unfilledDates = []
        const cur = new Date(effFrom)
        while (cur <= toDate && cur <= today) {
          const iso = _toISO(cur)
          if (cur.getDay() !== 0 && !_isHoliday(iso)) {
            wdCount++
            // A day on approved full-day leave isn't expected, and can't be "unfilled" either.
            if (!_isFullLeaveDay(iso, drLeaves)) {
              expected += _isHalfLeaveDay(iso, drLeaves) ? 4.5 : 9
              if (cur <= teamCutoff && !loggedDates.has(iso)) { unfilled++; unfilledDates.push(iso) }
            }
          }
          cur.setDate(cur.getDate() + 1)
        }

        return { dr, logged, expected, wdCount, unfilled, unfilledDates, util: expected > 0 ? Math.round((logged / expected) * 100) : 0 }
      })

      // ── Aggregate stats ───────────────────────────────────
      const totalLogged   = memberStats.reduce((s, m) => s + m.logged, 0)
      const totalExpected = memberStats.reduce((s, m) => s + m.expected, 0)
      const totalUnfilled = memberStats.reduce((s, m) => s + m.unfilled, 0)
      const avgUtil       = totalExpected > 0 ? Math.round((totalLogged / totalExpected) * 100) : 0
      const utilCls       = avgUtil >= 85 ? 'stat-value--good' : avgUtil >= 60 ? 'stat-value--warn' : 'stat-value--bad'

      // ── Leave taken (approved days up to today; pending kept separate) ──
      const leaveByMember = {}
      selectedMembers.forEach(dr => { leaveByMember[dr.id] = _leaveInRange(_teamLeave.filter(l => l.employee_id === dr.id), fromISO, toISO) })
      const leaveVals      = Object.values(leaveByMember)
      const totalLeaveDays = leaveVals.reduce((s, l) => s + l.days, 0)
      const totalPendingLv = leaveVals.reduce((s, l) => s + l.pendingCount, 0)
      const membersOnLeave = leaveVals.filter(l => l.days > 0).length

      // ── Top entities (combined) ───────────────────────────
      const entityMap = {}
      selectedMembers.forEach(dr => {
        const drEntries = (_teamAllEntries[dr.id] || []).filter(e => e.date >= fromISO && e.date <= toISO && ['submitted', 'approved'].includes(e.status))
        drEntries.forEach(e => {
          const name = e.work_type === 'internal'
            ? (e.internal_entity?.entity_name || e.internal_project?.name || 'Internal')
            : (e.entity?.entity_name           || e.clients?.client_name   || 'Client')
          entityMap[name] = (entityMap[name] || 0) + parseFloat(e.hours || 0)
        })
      })
      const topEntities = Object.entries(entityMap).sort((a, b) => b[1] - a[1]).slice(0, 6)
      const maxEH = topEntities[0]?.[1] || 1

      const entityRowsHtml = topEntities.length
        ? topEntities.map(([name, hrs], i) => {
            const pct  = totalLogged > 0 ? Math.round((hrs / totalLogged) * 100) : 0
            const barW = Math.round((hrs / maxEH) * 100)
            const clr  = CHART_COLORS[i % CHART_COLORS.length]
            return `
              <div style="display:flex;align-items:center;gap:10px;padding:5px 0;">
                <span style="width:8px;height:8px;border-radius:50%;background:${clr};flex-shrink:0;align-self:flex-start;margin-top:5px;"></span>
                <span style="flex:1;min-width:0;font-size:12px;font-weight:500;word-break:break-word;" title="${Utils.escapeHtml(name)}">${Utils.escapeHtml(name)}</span>
                <div style="flex:2;background:var(--bg);border-radius:4px;height:5px;overflow:hidden;flex-shrink:0;">
                  <div style="height:100%;width:${barW}%;background:${clr};border-radius:4px;"></div>
                </div>
                <span style="font-size:11px;color:var(--text-muted);width:30px;text-align:right;flex-shrink:0;">${hrs.toFixed(0)}h</span>
                <span style="font-size:11px;color:var(--text-muted);width:28px;text-align:right;flex-shrink:0;">${pct}%</span>
              </div>`
          }).join('')
        : '<p style="font-size:13px;color:var(--text-muted);margin:0;">No entries in this period.</p>'

      // ── Per-member table rows ─────────────────────────────
      const tableRows = memberStats.map(({ dr, logged, expected, util, unfilled, unfilledDates }) => {
        const uCls = util >= 85 ? '#059669' : util >= 60 ? '#D97706' : '#DC2626'
        const img  = dr.profile_image_url
          ? `<img src="${Utils.escapeHtml(dr.profile_image_url)}" style="width:26px;height:26px;border-radius:50%;object-fit:cover;flex-shrink:0;" alt="">`
          : `<span style="width:26px;height:26px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;flex-shrink:0;">${Utils.escapeHtml(Utils.getInitials(dr.name || '?'))}</span>`
        const unfilledCell = unfilled > 0
          ? `<button class="ts-unfilled-btn" data-dates="${Utils.escapeHtml(JSON.stringify(unfilledDates))}" data-name="${Utils.escapeHtml(dr.name || '')}" style="font-size:12px;font-weight:500;color:#DC2626;font-variant-numeric:tabular-nums;background:none;border:none;cursor:pointer;padding:0;font-family:inherit;text-decoration:underline dotted;text-underline-offset:2px;">${unfilled}</button>`
          : `<span style="font-size:12px;font-weight:500;color:#059669;font-variant-numeric:tabular-nums;">0</span>`
        const lv       = leaveByMember[dr.id]
        const leaveTip = [
          ...Object.entries(lv.byType).map(([t, n]) => `${t}: ${_fmtLeaveDays(n)}`),
          lv.pendingCount ? `${lv.pendingCount} pending approval` : '',
        ].filter(Boolean).join(' · ')
        const leaveCell = (lv.days > 0 || lv.pendingCount > 0)
          ? `<span title="${Utils.escapeHtml(leaveTip)}" style="font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;">${_fmtLeaveDays(lv.days)}${lv.pendingCount ? `<span style="color:#D97706;font-size:10.5px;font-weight:600;"> +${lv.pendingCount}</span>` : ''}</span>`
          : `<span style="font-size:12px;color:var(--text-muted);">—</span>`
        return `
          <tr style="border-bottom:1px solid var(--border);">
            <td style="padding:7px 6px;">
              <div style="display:flex;align-items:center;gap:8px;">
                ${img}
                <div style="min-width:0;">
                  <div title="${Utils.escapeHtml(dr.name || 'Unknown')}" style="font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100px;">${Utils.escapeHtml(dr.name || 'Unknown')}</div>
                </div>
              </div>
            </td>
            <td style="padding:7px 6px;text-align:right;font-variant-numeric:tabular-nums;font-size:12px;">${logged.toFixed(1)}h</td>
            <td style="padding:7px 6px;text-align:right;">
              <span style="font-size:12px;font-weight:600;color:${uCls};font-variant-numeric:tabular-nums;">${util}%</span>
            </td>
            <td style="padding:7px 6px;text-align:right;">${unfilledCell}</td>
            <td style="padding:7px 6px;text-align:right;white-space:nowrap;">${leaveCell}</td>
          </tr>`
      }).join('')

      // ── 3-month trend (combined, always 3 months ending at toDate) ──
      const trendMonths = []
      for (let i = 2; i >= 0; i--) {
        const ms = new Date(toDate.getFullYear(), toDate.getMonth() - i, 1)
        const me = new Date(toDate.getFullYear(), toDate.getMonth() - i + 1, 0)
        const lbl = ms.toLocaleDateString('en-IN', { month: 'short' })
        let hrs = 0
        selectedMembers.forEach(dr => {
          hrs += (_teamAllEntries[dr.id] || [])
            .filter(e => e.date >= _toISO(ms) && e.date <= _toISO(me) && ['submitted', 'approved'].includes(e.status))
            .reduce((s, e) => s + parseFloat(e.hours || 0), 0)
        })
        trendMonths.push({ label: lbl, year: ms.getFullYear(), month: ms.getMonth(), hours: hrs })
      }

      // ── Client drill-down ─────────────────────────────────────
      // Level 1: Client/Project → Level 2: Work Area → Level 3: individual entries
      const drillMap = {}
      // memberById for name lookup in L3
      const memberById = {}
      selectedMembers.forEach(dr => { memberById[dr.id] = dr })

      selectedMembers.forEach(dr => {
        const drEntries = (_teamAllEntries[dr.id] || []).filter(e => e.date >= fromISO && e.date <= toISO && ['submitted', 'approved'].includes(e.status))
        drEntries.forEach(e => {
          const isInt = e.work_type === 'internal'
          const l1    = isInt ? (e.internal_project?.name || 'Internal') : (e.clients?.client_name || 'Unknown Client')
          const l2    = isInt ? (e.internal_entity?.entity_name || '—') : (e.entity?.entity_name || '—')
          const hrs   = parseFloat(e.hours || 0)
          if (!drillMap[l1]) drillMap[l1] = { total: 0, sub: {}, isInternal: isInt }
          drillMap[l1].total += hrs
          if (!drillMap[l1].sub[l2]) drillMap[l1].sub[l2] = { total: 0, entries: [] }
          drillMap[l1].sub[l2].total += hrs
          drillMap[l1].sub[l2].entries.push({ empId: dr.id, date: e.date, hours: hrs, desc: e.work_description || e.task_description || e.description || '', status: e.status })
        })
      })

      const drillEntries = Object.entries(drillMap).sort((a, b) => b[1].total - a[1].total)
      const drillMax = drillEntries[0]?.[1].total || 1
      const drillVisible = drillEntries.slice(0, 8)
      const drillHidden  = drillEntries.slice(8)

      const _buildDrillRow = ([client, val], idx) => {
        const pct      = totalLogged > 0 ? Math.round((val.total / totalLogged) * 100) : 0
        const barW     = Math.round((val.total / drillMax) * 100)
        const accent   = val.isInternal ? '#6366F1' : '#059669'
        const tagBg    = val.isInternal ? '#EEF2FF' : '#F0FDF4'
        const tagLabel = val.isInternal ? 'Internal' : 'Client'

        const subRows = Object.entries(val.sub).sort((a, b) => b[1].total - a[1].total).map(([area, aVal]) => {
          const areaId = btoa(encodeURIComponent(client + '||' + area)).replace(/[^a-z0-9]/gi, '').slice(0, 24)
          // Group entries by week (Monday–Sunday bands), oldest first
          const _weekOf = iso => {
            const d = new Date(iso + 'T00:00:00')
            const day = d.getDay()
            const mon = new Date(d)
            mon.setDate(d.getDate() - (day === 0 ? 6 : day - 1))
            return mon.toISOString().slice(0, 10)
          }
          const weekBandMap = {}
          aVal.entries.forEach(en => {
            const wk = _weekOf(en.date)
            if (!weekBandMap[wk]) weekBandMap[wk] = []
            weekBandMap[wk].push(en)
          })
          const weekBandKeys = Object.keys(weekBandMap).sort()
          const entryRows = weekBandKeys.map((wk, wi) => {
            const wEntries = weekBandMap[wk].sort((a, b) => a.date.localeCompare(b.date))
            const wTotal   = wEntries.reduce((s, e) => s + e.hours, 0)
            const monDate  = new Date(wk + 'T00:00:00')
            const sunDate  = new Date(monDate); sunDate.setDate(monDate.getDate() + 6)
            const fmt      = d => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
            const weekLabel = fmt(monDate) + ' – ' + fmt(sunDate)
            const weekId   = areaId + '-w' + wi
            const isLatest = wi === weekBandKeys.length - 1

            const eRows = wEntries.map(en => {
              const emp     = memberById[en.empId]
              const empName = emp?.name || 'Unknown'
              const empImg  = emp?.profile_image_url
                ? `<img src="${Utils.escapeHtml(emp.profile_image_url)}" style="width:20px;height:20px;border-radius:50%;object-fit:cover;flex-shrink:0;" alt="">`
                : `<span style="width:20px;height:20px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;flex-shrink:0;">${Utils.escapeHtml(Utils.getInitials(empName))}</span>`
              const statusDot = en.status === 'approved'
                ? `<span style="width:6px;height:6px;border-radius:50%;background:#059669;flex-shrink:0;" title="Approved"></span>`
                : `<span style="width:6px;height:6px;border-radius:50%;background:#F59E0B;flex-shrink:0;" title="Submitted"></span>`
              const dateStr = new Date(en.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })
              return `
                <div class="ts-drill-entry-row">
                  ${empImg}
                  <span style="font-size:12px;font-weight:500;flex-shrink:0;min-width:90px;">${Utils.escapeHtml(empName)}</span>
                  <span style="font-size:11px;color:var(--text-muted);flex-shrink:0;min-width:72px;">${dateStr}</span>
                  ${en.desc ? `<span style="font-size:11px;color:var(--text-muted);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${Utils.escapeHtml(en.desc)}">${Utils.escapeHtml(en.desc)}</span>` : `<span style="flex:1;"></span>`}
                  ${statusDot}
                  <span style="font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;flex-shrink:0;">${en.hours.toFixed(1)}h</span>
                </div>`
            }).join('')

            return `
              <div class="ts-drill-week-band">
                <div class="ts-drill-week-header" data-week-id="${weekId}" style="cursor:pointer;display:flex;align-items:center;gap:8px;padding:7px 12px 7px 10px;background:var(--bg-card);border-bottom:1px solid var(--border);">
                  <svg data-wk-arrow="${weekId}" xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="flex-shrink:0;color:var(--primary);transition:transform .15s;${isLatest ? 'transform:rotate(90deg);' : ''}"><polyline points="9 18 15 12 9 6"/></svg>
                  <span style="font-size:11.5px;font-weight:700;color:var(--primary);flex:1;">${weekLabel}</span>
                  <span style="font-size:11px;color:var(--text-muted);margin-right:6px;">${wEntries.length} entr${wEntries.length === 1 ? 'y' : 'ies'}</span>
                  <span style="font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--text);">${wTotal.toFixed(1)}h</span>
                </div>
                <div data-week-entries="${weekId}" style="display:${isLatest ? 'block' : 'none'};">${eRows}</div>
              </div>`
          }).join('')
          return `
            <div class="ts-drill-sub-row" data-area-id="${areaId}" style="cursor:pointer;">
              <svg class="ts-drill-area-arrow" xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="flex-shrink:0;color:var(--text-muted);transition:transform .15s;"><polyline points="9 18 15 12 9 6"/></svg>
              <span style="flex:1;font-size:12px;color:var(--text);">${Utils.escapeHtml(area)}</span>
              <span style="font-size:11px;color:var(--text-muted);margin-right:4px;">${aVal.entries.length} entr${aVal.entries.length === 1 ? 'y' : 'ies'}</span>
              <span style="font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;">${aVal.total.toFixed(1)}h</span>
            </div>
            <div class="ts-drill-entries" data-entries-for="${areaId}" style="display:none;">${entryRows}</div>`
        }).join('')

        return `
          <div class="ts-drill-row" data-drill-id="${Utils.escapeHtml(client)}" style="border-left:3px solid ${accent};">
            <div class="ts-drill-row-header" style="padding:10px 14px 6px 13px;">
              <svg class="ts-drill-arrow" xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
              <span style="flex:1;font-size:13px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${Utils.escapeHtml(client)}">${Utils.escapeHtml(client)}</span>
              <span style="font-size:10px;padding:1px 6px;background:${tagBg};color:${accent};border-radius:99px;font-weight:600;flex-shrink:0;margin-right:8px;">${tagLabel}</span>
              <span style="font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;flex-shrink:0;">${val.total.toFixed(1)}h</span>
              <span style="font-size:11px;color:var(--text-muted);width:30px;text-align:right;flex-shrink:0;">${pct}%</span>
            </div>
            <div style="padding:0 14px 8px 13px;">
              <div style="height:4px;background:var(--border);border-radius:99px;overflow:hidden;">
                <div style="height:100%;width:${barW}%;background:${accent};border-radius:99px;transition:width .3s;"></div>
              </div>
            </div>
            <div class="ts-drill-sub" style="display:none;">${subRows}</div>
          </div>`
      }

      const drillRows = [
        ...drillVisible.map((e, i) => _buildDrillRow(e, i)),
        drillHidden.length ? `
          <div id="ts-drill-hidden-rows" style="display:none;">
            ${drillHidden.map((e, i) => _buildDrillRow(e, drillVisible.length + i)).join('')}
          </div>
          <div id="ts-drill-more-wrap" style="border-top:1px solid var(--border);">
            <button id="ts-drill-show-more" style="width:100%;padding:10px;font-size:12px;color:#0F4799;background:none;border:none;cursor:pointer;font-family:inherit;">
              Show ${drillHidden.length} more client${drillHidden.length > 1 ? 's' : ''}…
            </button>
          </div>` : ''
      ].join('')

      // Everything the export needs, exactly as computed for the screen above
      _teamExport = {
        fromISO, toISO,
        memberStats, memberById, drillMap, trendMonths, entityMap,
        totals: {
          logged: totalLogged, expected: totalExpected, unfilled: totalUnfilled, avgUtil,
          onTrack: memberStats.filter(m => m.util >= 85).length,
        },
        leave: { byMember: leaveByMember, totalDays: totalLeaveDays, pendingCount: totalPendingLv, membersOnLeave },
        // every entry in the period, all statuses — the export shows approved/draft/rejected too
        entriesByMember: Object.fromEntries(selectedMembers.map(dr => [dr.id, (_teamAllEntries[dr.id] || []).filter(e => e.date >= fromISO && e.date <= toISO)])),
      }

      body.innerHTML = `
        <div class="grid-5 mb-4">
          <div class="stat-card">
            <div class="stat-label">Avg Utilization</div>
            <div class="stat-value ${utilCls}" style="font-variant-numeric:tabular-nums;">${avgUtil}%</div>
            <div class="stat-delta">${totalLogged.toFixed(1)}h of ${totalExpected.toFixed(0)}h expected</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Unfilled Days</div>
            <div class="stat-value ${totalUnfilled > 0 ? 'stat-value--bad' : 'stat-value--good'}" style="font-variant-numeric:tabular-nums;">${totalUnfilled}</div>
            <div class="stat-delta">Across ${selectedMembers.length} member${selectedMembers.length !== 1 ? 's' : ''}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Logged Hours</div>
            <div class="stat-value" style="font-variant-numeric:tabular-nums;">${totalLogged.toFixed(1)}h</div>
            <div class="stat-delta">${selectedMembers.length} member${selectedMembers.length !== 1 ? 's' : ''} selected</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Members On Track</div>
            <div class="stat-value stat-value--good" style="font-variant-numeric:tabular-nums;">${memberStats.filter(m => m.util >= 85).length}</div>
            <div class="stat-delta">of ${selectedMembers.length} ≥ 85% utilization</div>
          </div>
          <div class="stat-card" title="${Utils.escapeHtml(_LEAVE_CARD_TIP)}">
            <div class="stat-label">Leave Taken</div>
            <div class="stat-value" style="font-variant-numeric:tabular-nums;">${_fmtLeaveDays(totalLeaveDays)}<span style="font-size:13px;font-weight:500;color:var(--text-muted);"> day${totalLeaveDays === 1 ? '' : 's'}</span></div>
            <div class="stat-delta">${membersOnLeave} of ${selectedMembers.length} member${selectedMembers.length !== 1 ? 's' : ''}${totalPendingLv ? ` · <span style="color:#D97706;">${totalPendingLv} pending</span>` : ''}</div>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:2fr 1.2fr;gap:16px;margin-bottom:16px;">
          <div class="ts-chart-card" style="margin-bottom:0;">
            <div class="ts-chart-title">3-Month Trend</div>
            <div class="ts-chart-wrap"><canvas id="ts-team-trend-chart"></canvas></div>
          </div>
          <div class="ts-chart-card" style="margin-bottom:0;">
            <div class="ts-chart-title">Top Entities</div>
            <p style="font-size:11px;color:var(--text-muted);margin:-8px 0 12px;">Where team's time went</p>
            ${entityRowsHtml}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1.2fr 2fr;gap:16px;margin-bottom:16px;">
          <div class="ts-chart-card" style="margin-bottom:0;padding:0;overflow:hidden;">
            <div style="padding:16px 16px 12px;">
              <div class="ts-chart-title" style="margin-bottom:0;">Member Breakdown</div>
            </div>
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:340px;">
                <thead>
                  <tr style="border-bottom:1px solid var(--border);">
                    <th style="padding:7px 6px;text-align:left;font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;">Member</th>
                    <th style="padding:7px 6px;text-align:right;font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;">Logged</th>
                    <th style="padding:7px 6px;text-align:right;font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;">Util%</th>
                    <th style="padding:7px 6px;text-align:right;font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;">Unfilled</th>
                    <th style="padding:7px 6px;text-align:right;font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;" title="Leave days taken in this period. An amber +N means N requests are still pending approval.">Leave</th>
                  </tr>
                </thead>
                <tbody>${tableRows}</tbody>
              </table>
            </div>
          </div>
          <div class="ts-chart-card" style="margin-bottom:0;padding:0;overflow:hidden;">
            <div style="padding:16px 16px 12px;display:flex;align-items:baseline;gap:8px;">
              <div class="ts-chart-title" style="margin-bottom:0;">Client Drill-Down</div>
              <span style="font-size:11px;color:var(--text-muted);">Click a row to expand</span>
            </div>
            <div style="padding:0 0 8px;" id="ts-drill-rows">${drillRows}</div>
          </div>
        </div>
      `

      setTimeout(() => {
        const ctx = document.getElementById('ts-team-trend-chart')
        if (!ctx) return
        const c = new Chart(ctx, {
          type: 'bar',
          data: {
            labels: trendMonths.map(m => m.label),
            datasets: [{ label: 'Hours', data: trendMonths.map(m => m.hours), backgroundColor: '#1D4ED8', borderRadius: 4 }],
          },
          options: {
            responsive: true, maintainAspectRatio: true,
            plugins: { legend: { display: false } },
            scales: {
              x: { grid: { display: false }, ticks: { font: { size: 11 } } },
              y: { beginAtZero: true, ticks: { font: { size: 10 } } },
            },
          },
        })
        _insightsCharts.push(c)
      }, 0)

      // Drill-down toggle — L1 header
      body.querySelectorAll('.ts-drill-row').forEach(row => {
        row.dataset.bound = '1'
        row.querySelector('.ts-drill-row-header').addEventListener('click', () => {
          const sub   = row.querySelector('.ts-drill-sub')
          const arrow = row.querySelector('.ts-drill-arrow')
          const open  = sub.style.display !== 'none'
          sub.style.display     = open ? 'none' : 'block'
          arrow.style.transform = open ? '' : 'rotate(90deg)'
        })
      })
      // Show more / Show less toggle
      const showMoreBtn = body.querySelector('#ts-drill-show-more')
      if (showMoreBtn) {
        showMoreBtn.addEventListener('click', () => {
          const hiddenRows = body.querySelector('#ts-drill-hidden-rows')
          if (!hiddenRows) return
          const isOpen = hiddenRows.style.display !== 'none'
          hiddenRows.style.display = isOpen ? 'none' : 'block'
          showMoreBtn.textContent = isOpen
            ? `Show ${drillHidden.length} more client${drillHidden.length > 1 ? 's' : ''}…`
            : 'Show less'
          if (!isOpen) {
            // Bind handlers for newly revealed rows
            body.querySelectorAll('.ts-drill-row').forEach(row => {
              if (!row.dataset.bound) {
                row.dataset.bound = '1'
                row.querySelector('.ts-drill-row-header').addEventListener('click', () => {
                  const sub = row.querySelector('.ts-drill-sub'); const arrow = row.querySelector('.ts-drill-arrow')
                  const open = sub.style.display !== 'none'
                  sub.style.display = open ? 'none' : 'block'; arrow.style.transform = open ? '' : 'rotate(90deg)'
                })
              }
            })
            body.querySelectorAll('.ts-drill-sub-row[data-area-id]').forEach(areaRow => {
              if (!areaRow.dataset.bound) {
                areaRow.dataset.bound = '1'
                areaRow.addEventListener('click', (e) => {
                  e.stopPropagation()
                  const id = areaRow.dataset.areaId; const entries = body.querySelector(`.ts-drill-entries[data-entries-for="${id}"]`); const arrow = areaRow.querySelector('.ts-drill-area-arrow')
                  if (!entries) return; const open = entries.style.display !== 'none'
                  entries.style.display = open ? 'none' : 'block'; if (arrow) arrow.style.transform = open ? '' : 'rotate(90deg)'
                })
              }
            })
            _bindWeekBands(body)
          }
        })
      }

      // L2 work-area row → L3 entries
      body.querySelectorAll('.ts-drill-sub-row[data-area-id]').forEach(areaRow => {
        areaRow.addEventListener('click', (e) => {
          e.stopPropagation()
          const id       = areaRow.dataset.areaId
          const entries  = body.querySelector(`.ts-drill-entries[data-entries-for="${id}"]`)
          const arrow    = areaRow.querySelector('.ts-drill-area-arrow')
          if (!entries) return
          const open = entries.style.display !== 'none'
          entries.style.display   = open ? 'none' : 'block'
          if (arrow) arrow.style.transform = open ? '' : 'rotate(90deg)'
        })
      })

      // L3 week band toggle
      const _bindWeekBands = root => {
        root.querySelectorAll('.ts-drill-week-header[data-week-id]').forEach(wh => {
          if (wh.dataset.bound) return
          wh.dataset.bound = '1'
          wh.addEventListener('click', e => {
            e.stopPropagation()
            const id = wh.dataset.weekId
            const entriesDiv = root.querySelector(`[data-week-entries="${id}"]`)
            const arrow = root.querySelector(`[data-wk-arrow="${id}"]`)
            if (!entriesDiv) return
            const open = entriesDiv.style.display !== 'none'
            entriesDiv.style.display = open ? 'none' : 'block'
            if (arrow) arrow.style.transform = open ? '' : 'rotate(90deg)'
          })
        })
      }
      _bindWeekBands(body)

      // Unfilled-dates popover
      let _activePopover = null
      const _closePopover = () => { if (_activePopover) { _activePopover.remove(); _activePopover = null } }
      body.querySelectorAll('.ts-unfilled-btn').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation()
          _closePopover()
          const dates = JSON.parse(btn.dataset.dates || '[]')
          if (!dates.length) return
          const fmt = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })
          const pop = document.createElement('div')
          pop.style.cssText = 'position:absolute;z-index:999;background:var(--bg-card,#fff);border:1px solid var(--border,#e5e7eb);border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.12);padding:10px 0;min-width:160px;max-height:240px;overflow-y:auto;'
          pop.innerHTML = `
            <div style="padding:4px 12px 8px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--text-muted,#6b7280);border-bottom:1px solid var(--border,#e5e7eb);margin-bottom:4px;">Unfilled days</div>
            ${dates.map(d => `<div style="padding:5px 12px;font-size:12px;color:var(--text,#111827);">${fmt(d)}</div>`).join('')}`
          const rect = btn.getBoundingClientRect()
          const bodyRect = document.body.getBoundingClientRect()
          pop.style.top  = (rect.bottom - bodyRect.top + 4) + 'px'
          pop.style.left = Math.max(8, rect.right - bodyRect.left - 160) + 'px'
          document.body.appendChild(pop)
          _activePopover = pop
          let _leaveTimer = null
          const _scheduleClose = () => { _leaveTimer = setTimeout(_closePopover, 120) }
          const _cancelClose  = () => { clearTimeout(_leaveTimer) }
          btn.addEventListener('mouseleave', _scheduleClose)
          pop.addEventListener('mouseenter', _cancelClose)
          pop.addEventListener('mouseleave', _scheduleClose)
        })
      })
      document.addEventListener('click', _closePopover)
    }

    // Period filter
    content.querySelectorAll('.ts-insights-filter-btn[data-period]').forEach(btn => {
      btn.addEventListener('click', () => {
        const picker = document.getElementById('ts-insights-custom-picker')
        if (btn.dataset.period === 'custom') {
          content.querySelectorAll('.ts-insights-filter-btn[data-period]').forEach(b => b.classList.remove('ts-insights-filter-btn--active'))
          btn.classList.add('ts-insights-filter-btn--active')
          if (picker) { picker.style.display = 'flex'; picker.style.removeProperty('display'); picker.style.display = 'flex' }
          return
        }
        if (picker) picker.style.display = 'none'
        content.querySelectorAll('.ts-insights-filter-btn[data-period]').forEach(b => b.classList.remove('ts-insights-filter-btn--active'))
        btn.classList.add('ts-insights-filter-btn--active')
        _renderMyInsights(btn.dataset.period, allEntries)
      })
    })

    // Custom date range apply
    const applyBtn = document.getElementById('ts-insights-apply-btn')
    if (applyBtn) {
      applyBtn.addEventListener('click', async () => {
        const fromVal = document.getElementById('ts-insights-from-month')?.value
        const toVal   = document.getElementById('ts-insights-to-month')?.value
        if (!fromVal || !toVal || fromVal > toVal) return
        const body = document.getElementById('ts-insights-mine-body')
        if (body) body.innerHTML = '<p class="loading-text">Loading…</p>'
        const fromISO = fromVal + '-01'
        const [yr, mo] = toVal.split('-').map(Number)
        const toISO   = _toISO(new Date(yr, mo, 0))
        const { data } = await API.getTimesheetEntries(_user.id, fromISO, toISO)
        _renderMyInsights('custom', data || [], new Date(fromISO + 'T00:00:00'), new Date(yr, mo, 0))
      })
    }

    function _renderMyInsights(period, entries, customFrom, customTo) {
      // Destroy previous period's charts before re-rendering
      _insightsCharts.forEach(c => { try { c.destroy() } catch (_) {} })
      _insightsCharts = []

      const today = new Date()
      let fromDate, toDate

      if (period === 'this-month') {
        fromDate = new Date(today.getFullYear(), today.getMonth(), 1)
        toDate   = today
      } else if (period === 'last-month') {
        fromDate = new Date(today.getFullYear(), today.getMonth() - 1, 1)
        toDate   = new Date(today.getFullYear(), today.getMonth(), 0)
      } else if (period === 'custom') {
        fromDate = customFrom
        toDate   = customTo
      } else {
        fromDate = new Date(today.getFullYear(), today.getMonth() - 2, 1)
        toDate   = today
      }

      const fromISO = _toISO(fromDate)
      const toISO   = _toISO(toDate)

      // Honour joining date — never count days before the employee joined
      const joinDate      = _user.joining_date ? new Date(_user.joining_date + 'T00:00:00') : null
      const effectiveFrom = joinDate && joinDate > fromDate ? joinDate : fromDate

      // Leave taken in this period (approved; pending shown separately)
      const myLeave  = _leaveInRange(_myLeaves, fromISO, toISO)
      const leaveSub = [
        Object.entries(myLeave.byType).map(([t, n]) => `${Utils.escapeHtml(t)} ${_fmtLeaveDays(n)}`).join(' · '),
        myLeave.pendingCount ? `<span style="color:#D97706;">${myLeave.pendingCount} pending</span>` : '',
      ].filter(Boolean).join(' · ') || 'No leave in this period'

      // Logged hours = submitted + approved entries (drafts and rejected are not counted)
      const periodEntries = entries.filter(e => e.date >= fromISO && e.date <= toISO)
      const loggedEntries = periodEntries.filter(e => ['submitted', 'approved'].includes(e.status))

      // ── Expected hours ────────────────────────────────────────
      const { hours: expectedHours, workingDays: workingDaysCount } = _expectedHoursInRange(effectiveFrom, toDate, _myLeaves)

      // ── Logged hours & utilization ────────────────────────────
      const loggedHours = loggedEntries.reduce((s, e) => s + parseFloat(e.hours || 0), 0)
      const utilRate    = expectedHours > 0 ? Math.round((loggedHours / expectedHours) * 100) : 0
      const utilCls     = utilRate >= 80 ? 'stat-value--positive' : utilRate >= 50 ? '' : 'stat-value--warning'

      // ── Unfilled days ─────────────────────────────────────────
      const cutoff = new Date(today)
      cutoff.setDate(cutoff.getDate() - _editLockDays())
      cutoff.setHours(23, 59, 59, 999)
      const filledDates = new Set(loggedEntries.map(e => e.date))
      const missedDays  = []
      const missCur     = new Date(effectiveFrom)
      while (missCur <= toDate) {
        if (missCur > cutoff) break
        const iso = _toISO(missCur)
        if (missCur.getDay() !== 0 && !_isHoliday(iso) && !_isFullLeaveDay(iso, _myLeaves)) {
          if (!filledDates.has(iso)) missedDays.push(iso)
        }
        missCur.setDate(missCur.getDate() + 1)
      }
      const missedCls = missedDays.length === 0 ? 'stat-value--positive' : missedDays.length <= 3 ? '' : 'stat-value--warning'

      // ── Previous month hours (context card) ──────────────────
      const prevMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1)
      const prevMonthEnd   = new Date(today.getFullYear(), today.getMonth(), 0)
      const prevHours      = entries
        .filter(e => e.date >= _toISO(prevMonthStart) && e.date <= _toISO(prevMonthEnd) && ['submitted', 'approved'].includes(e.status))
        .reduce((s, e) => s + parseFloat(e.hours || 0), 0)
      const prevLabel = prevMonthStart.toLocaleDateString('en-IN', { month: 'long' })

      // ── Top entities ──────────────────────────────────────────
      const entityMap = {}
      loggedEntries.forEach(e => {
        const name = e.work_type === 'internal'
          ? (e.internal_entity?.entity_name || e.internal_project?.name || 'Internal')
          : (e.entity?.entity_name           || e.clients?.client_name   || 'Client')
        entityMap[name] = (entityMap[name] || 0) + parseFloat(e.hours || 0)
      })
      const topEntities = Object.entries(entityMap).sort((a, b) => b[1] - a[1]).slice(0, 6)
      const maxEntityH  = topEntities[0]?.[1] || 1

      const entityRowsHtml = topEntities.length
        ? topEntities.map(([name, hrs], i) => {
            const pct   = loggedHours > 0 ? Math.round((hrs / loggedHours) * 100) : 0
            const barW  = Math.round((hrs / maxEntityH) * 100)
            const color = CHART_COLORS[i % CHART_COLORS.length]
            return `
              <div style="display:flex;align-items:center;gap:10px;padding:6px 0;">
                <span style="width:8px;height:8px;border-radius:50%;background:${color};flex-shrink:0;display:inline-block;margin-top:1px;align-self:flex-start;"></span>
                <span style="flex:1;min-width:0;font-size:13px;font-weight:500;word-break:break-word;" title="${Utils.escapeHtml(name)}">${Utils.escapeHtml(name)}</span>
                <div style="flex:2;background:var(--bg);border-radius:4px;height:6px;overflow:hidden;flex-shrink:0;">
                  <div style="height:100%;width:${barW}%;background:${color};border-radius:4px;"></div>
                </div>
                <span style="font-size:12px;color:var(--text-muted);width:32px;text-align:right;font-variant-numeric:tabular-nums;flex-shrink:0;">${hrs.toFixed(0)}h</span>
                <span style="font-size:11px;color:var(--text-muted);width:30px;text-align:right;flex-shrink:0;">${pct}%</span>
              </div>`
          }).join('')
        : '<p style="font-size:13px;color:var(--text-muted);margin:0;">No entries in this period.</p>'

      // ── Trend chart — always 3 months ending at toDate's month ──
      // The trend is context; it doesn't mirror the period filter.
      const trendMonths = []
      for (let i = 2; i >= 0; i--) {
        const ms = new Date(toDate.getFullYear(), toDate.getMonth() - i, 1)
        const me = new Date(toDate.getFullYear(), toDate.getMonth() - i + 1, 0)
        const lbl = ms.toLocaleDateString('en-IN', { month: 'short' })
        const hrs = allEntries
          .filter(e => e.date >= _toISO(ms) && e.date <= _toISO(me) && ['submitted', 'approved'].includes(e.status))
          .reduce((s, e) => s + parseFloat(e.hours || 0), 0)
        const hasData = !joinDate || joinDate <= me
        trendMonths.push({ label: lbl, hours: hasData ? hrs : null })
      }

      const body = document.getElementById('ts-insights-mine-body')
      if (!body) return

      body.innerHTML = `
        <div class="grid-5 mb-4">
          <div class="stat-card">
            <div class="stat-label">Utilization Rate</div>
            <div class="stat-value ${utilCls}" style="font-variant-numeric:tabular-nums;">${utilRate}%</div>
            <div class="stat-delta">${loggedHours.toFixed(1)}h of ${expectedHours.toFixed(1)}h expected</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Unfilled Days</div>
            <div class="stat-value ${missedCls}" style="font-variant-numeric:tabular-nums;">${missedDays.length}</div>
            <div class="stat-delta">${missedDays.length === 0 ? 'All caught up!' : 'Days with no entry'}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Logged Hours</div>
            <div class="stat-value" style="font-variant-numeric:tabular-nums;">${loggedHours.toFixed(1)}h</div>
            <div class="stat-delta">${workingDaysCount} working day${workingDaysCount !== 1 ? 's' : ''}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">${prevLabel}</div>
            <div class="stat-value" style="color:var(--text-muted);font-variant-numeric:tabular-nums;">${prevHours.toFixed(1)}h</div>
            <div class="stat-delta">Previous month</div>
          </div>
          <div class="stat-card" title="${Utils.escapeHtml(_LEAVE_CARD_TIP)}">
            <div class="stat-label">Leave Taken</div>
            <div class="stat-value" style="font-variant-numeric:tabular-nums;">${_fmtLeaveDays(myLeave.days)}<span style="font-size:13px;font-weight:500;color:var(--text-muted);"> day${myLeave.days === 1 ? '' : 's'}</span></div>
            <div class="stat-delta">${leaveSub}</div>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:2fr 1.2fr;gap:16px;">
          <div class="ts-chart-card" style="margin-bottom:0;">
            <div class="ts-chart-title">3-Month Trend</div>
            <div class="ts-chart-wrap"><canvas id="ts-my-trend-chart"></canvas></div>
          </div>
          <div class="ts-chart-card" style="margin-bottom:0;">
            <div class="ts-chart-title">Top Entities</div>
            <p style="font-size:11px;color:var(--text-muted);margin:-8px 0 12px;">Where your time went</p>
            ${entityRowsHtml}
          </div>
        </div>
      `

      setTimeout(() => {
        if (typeof Chart === 'undefined') return
        const canvas = document.getElementById('ts-my-trend-chart')
        if (!canvas) return
        const trendColors = trendMonths.map((m, i) => i === trendMonths.length - 1 ? '#0F4799' : '#CBD5E1')
        const c = new Chart(canvas, {
          type: 'bar',
          data: {
            labels: trendMonths.map(m => m.label),
            datasets: [{
              data:            trendMonths.map(m => m.hours),
              backgroundColor: trendColors,
              borderRadius:    6,
            }],
          },
          options: {
            responsive: true, maintainAspectRatio: false,
            plugins: {
              legend: { display: false },
              tooltip: { callbacks: { label: ctx => ctx.parsed.y === null ? ' No data' : ` ${ctx.parsed.y.toFixed(1)}h` } },
            },
            scales: {
              x: { grid: { display: false }, ticks: { font: { size: 11 } } },
              y: { beginAtZero: true, ticks: { font: { size: 10 } } },
            },
          },
        })
        _insightsCharts.push(c)
      }, 0)
    }

    _renderMyInsights('this-month', allEntries)
  }

  function _statusBadge(status) {
    const cfg = STATUS[status] || { label: status, cls: 'badge--muted' }
    return `<span class="badge ${cfg.cls}">${cfg.label}</span>`
  }

  function _openApproveModal(entryId, personMode = false) {
    // Look in both team entries and person entries
    const entry = _teamEntries.find(e => e.id === entryId)
               || _teamPersonEntries.find(e => e.id === entryId)
    if (entry?.employee_id === _user.id) {
      Utils.showToast('You cannot approve your own timesheet entries.', 'error')
      return
    }

    Utils.openModal(`
      <div class="modal-header">
        <h3 class="modal-title">Approve Entry</h3>
        <button class="modal-close" onclick="Utils.closeModal()">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="form-group" style="margin-bottom:0;">
          <label class="form-label">Comment <span style="color:var(--text-muted);font-weight:400;">(optional)</span></label>
          <textarea class="form-input" id="ts-approve-comment" rows="3"
            placeholder="e.g. Looks good, keep it up!"
            style="resize:vertical;"></textarea>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn--ghost" onclick="Utils.closeModal()">Cancel</button>
        <button class="btn btn--primary" id="ts-approve-confirm">Approve</button>
      </div>
    `)

    document.getElementById('ts-approve-confirm')?.addEventListener('click', async () => {
      const comment = document.getElementById('ts-approve-comment').value.trim()
      const btn     = document.getElementById('ts-approve-confirm')
      btn.disabled    = true
      btn.textContent = 'Approving…'
      await _approveEntry(entryId, comment, personMode)
      btn.disabled    = false
      btn.textContent = 'Approve'
    })
  }

  async function _approveEntry(entryId, comment = '', personMode = false) {
    const entry = _teamEntries.find(e => e.id === entryId)
               || _teamPersonEntries.find(e => e.id === entryId)

    const { error } = await Config.supabase
      .from('timesheets')
      .update({
        status:           'approved',
        approved_by:      _user.id,
        approval_comment: comment || null,
        acted_at:         new Date().toISOString(),
        updated_at:       new Date().toISOString(),
      })
      .eq('id', entryId)
      .eq('status', 'submitted')

    if (error) {
      Utils.showToast('Failed to approve.', 'error')
    } else {
      if (entry?.employee_id) {
        API.createNotification({
          recipient_employee_id: entry.employee_id,
          type: 'approval',
          message: `Your timesheet entry has been approved${comment ? ': ' + comment : '.'}`,
          module: 'timesheet',
          record_id: entryId,
        })
      }
      Utils.closeModal()
      Utils.showToast('Entry approved.', 'success')
      if (personMode) { _loadPersonWeek() } else { _fetchTeamWeek() }
    }
  }

  function _openRejectModal(entryId, personMode = false) {
    const entry = _teamEntries.find(e => e.id === entryId)
               || _teamPersonEntries.find(e => e.id === entryId)
    if (entry?.employee_id === _user.id) {
      Utils.showToast('You cannot reject your own timesheet entries.', 'error')
      return
    }

    Utils.openModal(`
      <div class="modal-header">
        <h3 class="modal-title">Reject Entry</h3>
        <button class="modal-close" onclick="Utils.closeModal()">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px;">Provide a reason so the employee can fix and resubmit.</p>
        <div class="form-group" style="margin-bottom:0;">
          <label class="form-label">Reason for rejection</label>
          <textarea class="form-input" id="ts-reject-comment" rows="3"
            placeholder="e.g. Hours don't match the work described…"
            style="resize:vertical;"></textarea>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn--ghost" onclick="Utils.closeModal()">Cancel</button>
        <button class="btn btn--danger" id="ts-reject-confirm">Reject Entry</button>
      </div>
    `)

    document.getElementById('ts-reject-confirm')?.addEventListener('click', async () => {
      const comment = document.getElementById('ts-reject-comment').value.trim()
      const btn     = document.getElementById('ts-reject-confirm')
      btn.disabled    = true
      btn.textContent = 'Rejecting…'

      const { error } = await Config.supabase
        .from('timesheets')
        .update({ status: 'rejected', rejection_comment: comment || null, acted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', entryId)
        .eq('status', 'submitted')

      btn.disabled    = false
      btn.textContent = 'Reject Entry'

      if (error) {
        Utils.showToast('Failed to reject.', 'error')
      } else {
        if (entry?.employee_id) {
          API.createNotification({
            recipient_employee_id: entry.employee_id,
            type: 'rejection',
            message: `Your timesheet entry was rejected${comment ? ': ' + comment : '.'}`,
            module: 'timesheet',
            record_id: entryId,
          })
        }
        Utils.closeModal()
        Utils.showToast('Entry rejected.', 'success')
        if (personMode) { _loadPersonWeek() } else { _fetchTeamWeek() }
      }
    })
  }

  /* ── Bulk approve/reject (All Submissions view) ──────────── */
  function _openBulkModal(action) {
    // Re-derive from _teamEntries rather than trusting the Set blindly — a
    // stale id (already decided by someone else, or no longer selectable)
    // is simply dropped here instead of being sent to the server.
    const ids = Array.from(_teamSelectedIds).filter(id => {
      const e = _teamEntries.find(x => x.id === id)
      return e && e.status === 'submitted' && _canApproveEmployee(e.employee_id)
    })
    if (!ids.length) { Utils.showToast('Nothing selected.', 'error'); return }

    const isApprove = action === 'approve'
    const n = ids.length

    Utils.openModal(`
      <div class="modal-header">
        <h3 class="modal-title">${isApprove ? 'Approve' : 'Reject'} ${n} Entr${n === 1 ? 'y' : 'ies'}</h3>
        <button class="modal-close" onclick="Utils.closeModal()">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        ${isApprove
          ? `<p style="font-size:13px;color:var(--text-muted);margin-bottom:12px;">This approves all ${n} selected entries at once.</p>`
          : `<p style="font-size:13px;color:var(--text-muted);margin-bottom:12px;">This rejects all ${n} selected entries at once. Provide a reason so employees can fix and resubmit.</p>`
        }
        <div class="form-group" style="margin-bottom:0;">
          <label class="form-label">${isApprove ? 'Comment' : 'Reason for rejection'} <span style="color:var(--text-muted);font-weight:400;">${isApprove ? '(optional)' : ''}</span></label>
          <textarea class="form-input" id="ts-bulk-comment" rows="3"
            placeholder="${isApprove ? 'e.g. Looks good, keep it up!' : "e.g. Hours don't match the work described…"}"
            style="resize:vertical;"></textarea>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn--ghost" onclick="Utils.closeModal()">Cancel</button>
        <button class="btn ${isApprove ? 'btn--primary' : 'btn--danger'}" id="ts-bulk-confirm">${isApprove ? 'Approve All' : 'Reject All'}</button>
      </div>
    `)

    document.getElementById('ts-bulk-confirm')?.addEventListener('click', async () => {
      const comment = document.getElementById('ts-bulk-comment').value.trim()
      const btn     = document.getElementById('ts-bulk-confirm')
      btn.disabled    = true
      btn.textContent = isApprove ? 'Approving…' : 'Rejecting…'
      await (isApprove ? _bulkApproveEntries(ids, comment) : _bulkRejectEntries(ids, comment))
      btn.disabled    = false
      btn.textContent = isApprove ? 'Approve All' : 'Reject All'
    })
  }

  function _notifyByEmployee(affected, buildMessage, type) {
    const byEmp = {}
    affected.forEach(e => { (byEmp[e.employee_id] ??= []).push(e.id) })
    Object.entries(byEmp).forEach(([employee_id, entryIds]) => {
      API.createNotification({
        recipient_employee_id: employee_id,
        type,
        message: buildMessage(entryIds.length),
        module: 'timesheet',
      })
    })
  }

  async function _bulkApproveEntries(ids, comment) {
    const { data, error } = await Config.supabase
      .from('timesheets')
      .update({
        status:           'approved',
        approved_by:      _user.id,
        approval_comment: comment || null,
        acted_at:         new Date().toISOString(),
        updated_at:       new Date().toISOString(),
      })
      .in('id', ids)
      .eq('status', 'submitted')
      .select('id, employee_id')

    if (error) {
      Utils.showToast('Failed to approve the selected entries.', 'error')
      return
    }

    const affected = data || []
    _notifyByEmployee(affected, n => `${n} of your timesheet entries ${n === 1 ? 'has' : 'have'} been approved${comment ? ': ' + comment : '.'}`, 'approval')

    Utils.closeModal()
    Utils.showToast(
      affected.length < ids.length
        ? `${affected.length} of ${ids.length} approved — the rest were already decided by someone else.`
        : `${affected.length} entr${affected.length === 1 ? 'y' : 'ies'} approved.`,
      'success'
    )
    _teamSelectedIds.clear()
    await _fetchTeamWeek()
  }

  async function _bulkRejectEntries(ids, comment) {
    const { data, error } = await Config.supabase
      .from('timesheets')
      .update({
        status:             'rejected',
        rejection_comment:  comment || null,
        acted_at:           new Date().toISOString(),
        updated_at:         new Date().toISOString(),
      })
      .in('id', ids)
      .eq('status', 'submitted')
      .select('id, employee_id')

    if (error) {
      Utils.showToast('Failed to reject the selected entries.', 'error')
      return
    }

    const affected = data || []
    _notifyByEmployee(affected, n => `${n} of your timesheet entries ${n === 1 ? 'was' : 'were'} rejected${comment ? ': ' + comment : '.'}`, 'rejection')

    Utils.closeModal()
    Utils.showToast(
      affected.length < ids.length
        ? `${affected.length} of ${ids.length} rejected — the rest were already decided by someone else.`
        : `${affected.length} entr${affected.length === 1 ? 'y' : 'ies'} rejected.`,
      'success'
    )
    _teamSelectedIds.clear()
    await _fetchTeamWeek()
  }

  /* ── Date helpers ───────────────────────────────────────── */
  function _editLockDays() { return 7 }
  function _getMondayOf(date) {
    const d = new Date(date); const day = d.getDay()
    d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day))
    d.setHours(0, 0, 0, 0); return d
  }
  function _toISO(date)   {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  function _weekEnd(ws)   { const e = new Date(ws); e.setDate(e.getDate() + 6); return e }
  function _weekLabel(ws) {
    const opts = { month:'short', day:'numeric' }
    return `${ws.toLocaleDateString('en-IN', opts)} – ${_weekEnd(ws).toLocaleDateString('en-IN', { ...opts, year:'numeric' })}`
  }

  return { render, init }
})()

ModuleRegistry.register({
  key:       'timesheet',
  routeId:   'timesheet',
  label:     'Timesheet',
  order:     4,
  icon:      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`,
  getModule: () => Timesheet,
  features:  {
    log_entry:          'Log Time Entry',
    submit_timesheet:   'Submit Timesheet',
    approve_timesheets: 'Approve Team Timesheets',
    view_team_insights: "View Team's Insights (all employees)",
  },
})
