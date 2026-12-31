/**
 * docs/mobile-app.js
 * تطبيق الوكيل لمتابعة المعلمين (PWA) — يعمل مع السحابة الخاصة للمدرسة فقط (Supabase)
 * - مقيد باليوم الحالي فقط (لا يسمح بالرجوع ليوم سابق أو يوم قادم — ومقفل على مستوى السيرفر أيضاً)
 * - يعرض أسماء المعلمين المسند لهم حصص في الحصة المختارة فقط حسب الجدول المدرسي
 * - ينعكس الرصد مباشرة على الجهاز الرئيسي
 * - يدعم طلب إرسال رسالة تربوية عبر جوال الواتساب المفعل على الجهاز الرئيسي
 */
(function () {
  'use strict';

  const CREDS_KEY = 'jdawl_deputy_creds_v1';
  const PERIOD_NAMES = ['الأولى', 'الثانية', 'الثالثة', 'الرابعة', 'الخامسة', 'السادسة', 'السابعة', 'الثامنة'];
  const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

  let state = {
    cloudUrl: '',
    cloudKey: '',
    schoolCode: '',
    pin: '',
    todayDate: '',
    todayDow: -1,
    schoolMeta: {},
    scheduleSnapshot: {},
    deputy: null,
    attendanceMap: {},
    waQueueMap: {},
    selectedPeriod: 0,
    search: '',
    pollTimer: null,
    isBusy: false
  };

  function isFemale() {
    return (state.schoolMeta && state.schoolMeta.gender === 'female') ||
      new URLSearchParams(window.location.search).get('g') === 'female';
  }

  function statusLabel(code) {
    const fem = isFemale();
    if (code === 'present') return fem ? 'حاضرة' : 'حاضر';
    if (code === 'absent') return fem ? 'غائبة' : 'غائب';
    if (code === 'late') return fem ? 'متأخرة' : 'متأخر';
    if (code === 'excused') return fem ? 'مستأذنة' : 'مستأذن';
    return code;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg) {
    const el = document.getElementById('m-toast');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.style.display = 'none'; }, 2800);
  }

  function writeCookie(name, val) {
    try { document.cookie = `${name}=${encodeURIComponent(val)}; max-age=31536000; path=/; SameSite=Lax`; } catch (e) {}
  }

  function readCookie(name) {
    try {
      const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function saveCreds(obj) {
    try { localStorage.setItem(CREDS_KEY, JSON.stringify(obj)); } catch (e) {}
    try { writeCookie('jdw_dep_creds', JSON.stringify(obj)); } catch (e) {}
  }

  function loadCreds() {
    try {
      const ls = localStorage.getItem(CREDS_KEY);
      if (ls) return JSON.parse(ls);
    } catch (e) {}
    try {
      const ck = readCookie('jdw_dep_creds');
      if (ck) return JSON.parse(ck);
    } catch (e) {}
    return {};
  }

  function formatArabicToday(isoDate, dow) {
    const dayName = DAY_NAMES[dow] || '';
    if (!isoDate) return dayName;
    try {
      const d = new Date(`${isoDate}T12:00:00`);
      const hijri = new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', {
        day: 'numeric', month: 'long', year: 'numeric'
      }).format(d);
      return `${dayName} — ${hijri} (${isoDate})`;
    } catch (e) {
      return `${dayName} (${isoDate})`;
    }
  }

  async function callRpc(fnName, params) {
    const base = String(state.cloudUrl || '').trim().replace(/\/+$/, '');
    const key = String(state.cloudKey || '').trim();
    if (!base || !key) throw new Error('بيانات السحابة غير مكتملة — افتح الرابط المرسل لك من إدارة المدرسة.');
    const res = await fetch(`${base}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(params || {})
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = { raw: text }; }
    if (!res.ok) {
      throw new Error((json && (json.message || json.error)) || `HTTP ${res.status}`);
    }
    return json;
  }

  function applyLoginData(data) {
    state.todayDate = data.todayDate || '';
    state.todayDow = Number(data.todayDow);
    state.schoolMeta = data.schoolMeta || {};
    state.scheduleSnapshot = data.scheduleSnapshot || {};
    state.deputy = data.deputy || null;

    const aMap = {};
    (data.attendanceToday || []).forEach(r => { if (r && r.id) aMap[r.id] = r; });
    state.attendanceMap = aMap;

    const qMap = {};
    (data.waQueueToday || []).forEach(q => {
      if (q) qMap[`${q.period}__${q.teacherId}`] = q;
    });
    state.waQueueMap = qMap;

    document.body.classList.toggle('theme-female', isFemale());
  }

  function makeAttId(period, teacherId) {
    return `${state.todayDate}__${period}__${teacherId}`;
  }

  function getMaxPeriodsToday() {
    if (state.todayDow < 0 || state.todayDow > 4) return 0;
    const dp = (state.scheduleSnapshot && state.scheduleSnapshot.dayPeriods) || {};
    return Math.max(1, Number(dp[state.todayDow]) || 7);
  }

  function getTeachersForPeriod(pIdx) {
    if (state.todayDow < 0 || state.todayDow > 4) return [];
    const days = (state.scheduleSnapshot && state.scheduleSnapshot.days) || {};
    const dayObj = days[state.todayDow] || {};
    return Array.isArray(dayObj[pIdx]) ? dayObj[pIdx] : [];
  }

  function buildPedagogicalMessage(item, rec) {
    const fem = isFemale();
    const schoolName = (state.schoolMeta && state.schoolMeta.schoolName) || 'إدارة المدرسة';
    const periodName = PERIOD_NAMES[state.selectedPeriod] || `الحصة ${state.selectedPeriod + 1}`;
    const dateLabel = formatArabicToday(state.todayDate, state.todayDow);
    const delayTxt = Number(rec && rec.delayMinutes) > 0 ? ` (لمدة ${rec.delayMinutes} دقيقة)` : '';
    const title = fem ? 'الأستاذة الفاضلة' : 'الأستاذ الفاضل';
    const students = fem ? 'بناتنا الطالبات' : 'أبنائنا الطلاب';

    const customTpl = rec && rec.status === 'absent'
      ? (state.schoolMeta.absentTemplate || '').trim()
      : (state.schoolMeta.lateTemplate || '').trim();
    if (customTpl) {
      return customTpl
        .replace(/\{اسم_المعلم\}/g, item.teacherName || '')
        .replace(/\{الحصة\}/g, periodName)
        .replace(/\{الفصل\}/g, item.sectionLabel || '---')
        .replace(/\{المادة\}/g, item.subjectName || '---')
        .replace(/\{التاريخ\}/g, dateLabel)
        .replace(/\{المدرسة\}/g, schoolName)
        .replace(/\{الدقائق\}/g, delayTxt);
    }

    if (rec && rec.status === 'absent') {
      return (
        `السلام عليكم ورحمة الله وبركاته\n` +
        `${title} / ${item.teacherName}\n` +
        `نرجو أن تكونوا بخير وعافية، ونُثمّن دائماً جهودكم المباركة وعطاءكم التربوي لـ${students}.\n\n` +
        `نودّ إحاطتكم الكريمة بأنه قد تبيّن عدم التواجد في الحصة *${periodName}*` +
        (item.sectionLabel ? ` (الفصل: *${item.sectionLabel}*` + (item.subjectName ? ` — المادة: *${item.subjectName}*` : '') + `)` : '') +
        ` وذلك ليوم ${dateLabel}.\n\n` +
        `نأمل التكرم بمراجعة إدارة المدرسة لتوضيح الظروف أو استكمال اللازم، سائلين الله لكم دوام التوفيق والسداد.\n` +
        `مع خالص التقدير والاحترام،\n${schoolName}`
      );
    }
    return (
      `السلام عليكم ورحمة الله وبركاته\n` +
      `${title} / ${item.teacherName}\n` +
      `نُقدّر جهودكم المباركة وعطاءكم المستمر في خدمة ${students}.\n\n` +
      `نودّ لفت عنايتكم الكريمة إلى رصد تأخّر عن بداية الحصة *${periodName}*${delayTxt}` +
      (item.sectionLabel ? ` (الفصل: *${item.sectionLabel}*` + (item.subjectName ? ` — المادة: *${item.subjectName}*` : '') + `)` : '') +
      ` وذلك ليوم ${dateLabel}.\n\n` +
      `وكلّنا ثقة بحرصكم المعهود على انتظام سير الحصص واستثمار وقت ${students} على الوجه الأمثل.\n` +
      `شاكرين لكم كريم تعاونكم وتفهمكم، وبارك الله في جهودكم.\n${schoolName}`
    );
  }

  function renderApp() {
    const fem = isFemale();
    document.getElementById('hdr-school').textContent = (state.schoolMeta && state.schoolMeta.schoolName) || 'المدرسة';
    document.getElementById('hdr-deputy').textContent = state.deputy ? `${state.deputy.name} — ${state.deputy.title || ''}` : '';
    document.getElementById('hdr-today-label').textContent = '📆 ' + formatArabicToday(state.todayDate, state.todayDow);
    document.getElementById('btn-mark-rest').textContent = `✅ تحضير الباقين (${statusLabel('present')})`;

    const pillsEl = document.getElementById('period-pills');
    const statsEl = document.getElementById('stats-strip');
    const listEl = document.getElementById('teachers-list');

    if (state.todayDow < 0 || state.todayDow > 4) {
      pillsEl.innerHTML = '';
      statsEl.innerHTML = '';
      listEl.innerHTML = `<div class="card" style="text-align:center;padding:2rem 1rem;">
        <div style="font-size:2.4rem;margin-bottom:0.5rem;">🌴</div>
        <h3 style="font-weight:900;margin-bottom:0.35rem;">اليوم إجازة نهاية الأسبوع</h3>
        <p style="font-size:0.84rem;color:#64748b;font-weight:700;">لا توجد حصص مسندة في الجدول المدرسي لهذا اليوم، والتحضير متاح لأيام الدراسة (الأحد إلى الخميس) كل يوم بيومه فقط.</p>
      </div>`;
      return;
    }

    const maxP = getMaxPeriodsToday();
    if (state.selectedPeriod >= maxP) state.selectedPeriod = 0;

    let pillsHtml = '';
    for (let p = 0; p < maxP; p++) {
      const teachersP = getTeachersForPeriod(p);
      const markedP = teachersP.filter(t => !!state.attendanceMap[makeAttId(p, t.teacherId)]).length;
      pillsHtml += `
        <button type="button" class="period-btn ${p === state.selectedPeriod ? 'active' : ''}" onclick="window.JDAWL_MOBILE.selectPeriod(${p})">
          ${PERIOD_NAMES[p] || (p + 1)}
          <small>${markedP}/${teachersP.length}</small>
        </button>
      `;
    }
    pillsEl.innerHTML = pillsHtml;

    const scheduled = getTeachersForPeriod(state.selectedPeriod);
    const counts = { total: scheduled.length, present: 0, absent: 0, late: 0, excused: 0 };
    scheduled.forEach(t => {
      const r = state.attendanceMap[makeAttId(state.selectedPeriod, t.teacherId)];
      if (r && counts[r.status] !== undefined) counts[r.status]++;
    });

    statsEl.innerHTML = `
      <div class="stat-pill"><strong>${counts.total}</strong><span>الكل</span></div>
      <div class="stat-pill" style="color:#059669;"><strong>${counts.present}</strong><span>${statusLabel('present')}</span></div>
      <div class="stat-pill" style="color:#e11d48;"><strong>${counts.absent}</strong><span>${statusLabel('absent')}</span></div>
      <div class="stat-pill" style="color:#d97706;"><strong>${counts.late}</strong><span>${statusLabel('late')}</span></div>
      <div class="stat-pill" style="color:#0284c7;"><strong>${counts.excused}</strong><span>${statusLabel('excused')}</span></div>
    `;

    const q = (state.search || '').trim().toLowerCase();
    const filtered = q ? scheduled.filter(t =>
      (t.teacherName || '').toLowerCase().includes(q) ||
      (t.sectionLabel || '').toLowerCase().includes(q) ||
      (t.subjectName || '').toLowerCase().includes(q)
    ) : scheduled;

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="card" style="text-align:center;color:#64748b;font-weight:800;padding:1.5rem;">لا يوجد ${fem ? 'معلمات' : 'معلمون'} مسند لهم حصص في هذه الحصة.</div>`;
      return;
    }

    const allowWa = state.schoolMeta.allowDeputyWaSend !== false;

    listEl.innerHTML = filtered.map(item => {
      const rec = state.attendanceMap[makeAttId(state.selectedPeriod, item.teacherId)];
      const st = rec ? rec.status : '';
      const qItem = state.waQueueMap[`${state.selectedPeriod}__${item.teacherId}`];
      const canSendWa = allowWa && rec && (st === 'absent' || st === 'late');

      let waBtnHtml = '';
      if (canSendWa) {
        if ((rec && rec.waSentAt) || (qItem && qItem.queueStatus === 'sent')) {
          waBtnHtml = `<button type="button" class="btn-wa-req sent" onclick="window.JDAWL_MOBILE.requestWa('${item.teacherId}')">✅ تم إرسال الرسالة التربوية من جوال الجهاز الرئيسي (إعادة)</button>`;
        } else if (qItem && qItem.queueStatus === 'pending') {
          waBtnHtml = `<button type="button" class="btn-wa-req pending" disabled>⏳ جاري الإرسال من جوال الجهاز الرئيسي...</button>`;
        } else if (qItem && qItem.queueStatus === 'failed') {
          waBtnHtml = `<button type="button" class="btn-wa-req failed" onclick="window.JDAWL_MOBILE.requestWa('${item.teacherId}')">⚠️ تعذر الإرسال (${esc(qItem.errorMsg || 'تأكد من تشغيل الجهاز الرئيسي')}) — إعادة المحاولة</button>`;
        } else {
          waBtnHtml = `<button type="button" class="btn-wa-req" onclick="window.JDAWL_MOBILE.requestWa('${item.teacherId}')">📩 إرسال رسالة تربوية (من جوال الجهاز الرئيسي)</button>`;
        }
      }

      return `
        <div class="teacher-card ${st ? 'st-' + st : ''}">
          <div class="tc-head">
            <div>
              <div class="tc-name">${esc(item.teacherName)}</div>
              <div class="tc-meta">🏫 ${esc(item.sectionLabel || '---')} ${item.subjectName ? `• 📚 ${esc(item.subjectName)}` : ''}</div>
            </div>
            <span class="tc-badge">${st ? statusLabel(st) : 'لم يُحضّر'}</span>
          </div>

          <div class="status-grid">
            <button type="button" class="st-btn ${st === 'present' ? 'active-present' : ''}" onclick="window.JDAWL_MOBILE.mark('${item.teacherId}','present')">✅ ${statusLabel('present')}</button>
            <button type="button" class="st-btn ${st === 'absent' ? 'active-absent' : ''}" onclick="window.JDAWL_MOBILE.mark('${item.teacherId}','absent')">❌ ${statusLabel('absent')}</button>
            <button type="button" class="st-btn ${st === 'late' ? 'active-late' : ''}" onclick="window.JDAWL_MOBILE.mark('${item.teacherId}','late')">⏰ ${statusLabel('late')}</button>
            <button type="button" class="st-btn ${st === 'excused' ? 'active-excused' : ''}" onclick="window.JDAWL_MOBILE.mark('${item.teacherId}','excused')">📝 ${statusLabel('excused')}</button>
          </div>

          ${rec ? `
            <div class="tc-extra">
              ${st === 'late' ? `<input type="number" min="1" max="90" value="${Number(rec.delayMinutes) || 10}" style="width:74px;text-align:center;" onchange="window.JDAWL_MOBILE.updateDetail('${item.teacherId}','delayMinutes',this.value)" placeholder="دقائق"> <span style="font-size:0.74rem;font-weight:800;color:#92400e;">دقيقة</span>` : ''}
              <input type="text" value="${esc(rec.note || '')}" style="flex:1;min-width:130px;" placeholder="ملاحظة اختيارية..." onchange="window.JDAWL_MOBILE.updateDetail('${item.teacherId}','note',this.value)">
            </div>
          ` : ''}

          ${waBtnHtml}
        </div>
      `;
    }).join('');
  }

  async function mark(teacherId, status) {
    const item = getTeachersForPeriod(state.selectedPeriod).find(t => t.teacherId === teacherId);
    if (!item) return;
    const id = makeAttId(state.selectedPeriod, teacherId);
    const ex = state.attendanceMap[id] || {};
    const record = {
      attDate: state.todayDate,
      period: state.selectedPeriod,
      teacherId: item.teacherId,
      teacherName: item.teacherName,
      teacherPhone: item.teacherPhone || '',
      sectionLabel: item.sectionLabel || '',
      subjectName: item.subjectName || '',
      status,
      delayMinutes: status === 'late' ? (Number(ex.delayMinutes) || 10) : 0,
      note: ex.note || ''
    };

    // تحديث فوري على الشاشة قبل الاستجابة لسرعة فائقة
    state.attendanceMap[id] = { ...ex, ...record, id };
    renderApp();

    try {
      const res = await callRpc('jdw_deputy_mark_attendance', {
        p_school_code: state.schoolCode,
        p_pin: state.pin,
        p_records: [record]
      });
      if (!res || res.ok === false) {
        toast('⚠️ ' + ((res && res.error) || 'تعذر الحفظ'));
        return;
      }
      if (Array.isArray(res.attendanceToday)) {
        const aMap = {};
        res.attendanceToday.forEach(r => { if (r && r.id) aMap[r.id] = r; });
        state.attendanceMap = aMap;
        renderApp();
      }
      toast(`✅ تم تسجيل (${item.teacherName}): ${statusLabel(status)}`);
    } catch (err) {
      toast('❌ تعذر الحفظ في السحابة: ' + (err.message || err));
    }
  }

  async function updateDetail(teacherId, field, value) {
    const id = makeAttId(state.selectedPeriod, teacherId);
    const ex = state.attendanceMap[id];
    if (!ex) return;
    if (field === 'delayMinutes') ex.delayMinutes = Math.max(0, Math.min(90, Number(value) || 0));
    else if (field === 'note') ex.note = String(value || '');
    try {
      await callRpc('jdw_deputy_mark_attendance', {
        p_school_code: state.schoolCode,
        p_pin: state.pin,
        p_records: [ex]
      });
      toast('✅ تم حفظ الملاحظة');
    } catch (e) {}
  }

  async function markRemainingPresent() {
    const scheduled = getTeachersForPeriod(state.selectedPeriod);
    const toMark = scheduled.filter(t => !state.attendanceMap[makeAttId(state.selectedPeriod, t.teacherId)]);
    if (toMark.length === 0) {
      toast('تم تحضير جميع المعلمين في هذه الحصة مسبقاً ✓');
      return;
    }
    const payload = toMark.map(item => ({
      attDate: state.todayDate,
      period: state.selectedPeriod,
      teacherId: item.teacherId,
      teacherName: item.teacherName,
      teacherPhone: item.teacherPhone || '',
      sectionLabel: item.sectionLabel || '',
      subjectName: item.subjectName || '',
      status: 'present',
      delayMinutes: 0,
      note: ''
    }));
    payload.forEach(r => { state.attendanceMap[makeAttId(r.period, r.teacherId)] = { ...r, id: makeAttId(r.period, r.teacherId) }; });
    renderApp();

    try {
      const res = await callRpc('jdw_deputy_mark_attendance', {
        p_school_code: state.schoolCode,
        p_pin: state.pin,
        p_records: payload
      });
      if (res && res.ok && Array.isArray(res.attendanceToday)) {
        const aMap = {};
        res.attendanceToday.forEach(r => { if (r && r.id) aMap[r.id] = r; });
        state.attendanceMap = aMap;
        renderApp();
        toast(`✅ تم تحضير (${payload.length}) ${statusLabel('present')} ومزامنتها فوراً`);
      }
    } catch (err) {
      toast('❌ تعذر المزامنة: ' + (err.message || err));
    }
  }

  async function requestWa(teacherId) {
    const item = getTeachersForPeriod(state.selectedPeriod).find(t => t.teacherId === teacherId);
    const rec = state.attendanceMap[makeAttId(state.selectedPeriod, teacherId)];
    if (!item || !rec) return;
    if (!confirm(`سيتم إرسال رسالة تربوية لـ (${item.teacherName}) عبر رقم الواتساب المفعل على الجهاز الرئيسي للمدرسة.\nهل تريد الإرسال الآن؟`)) return;

    const msg = buildPedagogicalMessage(item, rec);
    try {
      const res = await callRpc('jdw_deputy_queue_wa', {
        p_school_code: state.schoolCode,
        p_pin: state.pin,
        p_item: {
          period: state.selectedPeriod,
          teacherId: item.teacherId,
          teacherName: item.teacherName,
          teacherPhone: item.teacherPhone || '',
          statusType: rec.status,
          message: msg
        }
      });
      if (!res || res.ok === false) {
        toast('⚠️ ' + ((res && res.error) || 'تعذر إرسال الطلب'));
        return;
      }
      state.waQueueMap[`${state.selectedPeriod}__${teacherId}`] = {
        period: state.selectedPeriod,
        teacherId,
        queueStatus: 'pending'
      };
      renderApp();
      toast('⏳ تم إرسال الطلب للجهاز الرئيسي ليُرسل الرسالة عبر الواتساب...');
    } catch (err) {
      toast('❌ تعذر إرسال الطلب: ' + (err.message || err));
    }
  }

  async function login(silent = false) {
    const errEl = document.getElementById('login-err');
    const btn = document.getElementById('btn-login');
    if (errEl) errEl.classList.add('hidden');

    const code = (document.getElementById('inp-code').value || '').trim().toUpperCase();
    const pin = (document.getElementById('inp-pin').value || '').trim();
    const url = (document.getElementById('inp-url').value || state.cloudUrl || '').trim().replace(/\/+$/, '');
    const key = (document.getElementById('inp-key').value || state.cloudKey || '').trim();

    if (!code || !pin) {
      if (!silent && errEl) { errEl.textContent = 'يرجى إدخال رمز المدرسة والرقم السري.'; errEl.classList.remove('hidden'); }
      return;
    }
    if (!url || !key) {
      if (!silent && errEl) { errEl.textContent = 'بيانات السحابة غير موجودة — افتح الرابط المرسل لك من إدارة المدرسة أو أدخل بيانات السحابة.'; errEl.classList.remove('hidden'); }
      document.getElementById('cloud-fields').classList.remove('hidden');
      return;
    }

    state.cloudUrl = url;
    state.cloudKey = key;
    state.schoolCode = code;
    state.pin = pin;

    if (btn) { btn.disabled = true; btn.textContent = '⏳ جاري التحقق والدخول...'; }
    try {
      const res = await callRpc('jdw_deputy_login', {
        p_school_code: code,
        p_pin: pin
      });
      if (!res || res.ok === false) {
        if (errEl) { errEl.textContent = (res && res.error) || 'تعذر تسجيل الدخول.'; errEl.classList.remove('hidden'); }
        return;
      }

      saveCreds({ cloudUrl: url, cloudKey: key, schoolCode: code, pin });
      applyLoginData(res);
      document.getElementById('login-view').classList.add('hidden');
      document.getElementById('app-view').classList.remove('hidden');
      renderApp();
      startPolling();
    } catch (err) {
      if (errEl) { errEl.textContent = 'تعذر الاتصال بسحابة المدرسة: ' + (err.message || err); errEl.classList.remove('hidden'); }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'دخول وبدء التحضير اليومي'; }
    }
  }

  async function refreshNow(silent = false) {
    if (!state.schoolCode || !state.pin || state.isBusy) return;
    state.isBusy = true;
    try {
      const res = await callRpc('jdw_deputy_login', {
        p_school_code: state.schoolCode,
        p_pin: state.pin
      });
      if (res && res.ok) {
        applyLoginData(res);
        renderApp();
        if (!silent) toast('✅ تم تحديث بيانات اليوم');
      }
    } catch (e) {
      if (!silent) toast('⚠️ تعذر التحديث حالياً');
    } finally {
      state.isBusy = false;
    }
  }

  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => refreshNow(true), 6000);
  }

  function logout() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.deputy = null;
    document.getElementById('app-view').classList.add('hidden');
    document.getElementById('login-view').classList.remove('hidden');
  }

  function toggleCloudFields() {
    document.getElementById('cloud-fields').classList.toggle('hidden');
  }

  function selectPeriod(p) {
    state.selectedPeriod = Number(p) || 0;
    renderApp();
  }

  function onSearch(v) {
    state.search = v || '';
    renderApp();
  }

  function bootstrap() {
    const q = new URLSearchParams(window.location.search);
    const saved = loadCreds();
    const code = (q.get('c') || saved.schoolCode || '').trim().toUpperCase();
    const url = (q.get('u') || saved.cloudUrl || '').trim().replace(/\/+$/, '');
    const key = (q.get('k') || saved.cloudKey || '').trim();
    const pin = (q.get('p') || saved.pin || '').trim();
    const sn = (q.get('sn') || '').trim();

    if (q.get('g') === 'female') document.body.classList.add('theme-female');
    if (sn) document.getElementById('login-school-title').textContent = sn;

    state.cloudUrl = url;
    state.cloudKey = key;
    state.schoolCode = code;
    state.pin = pin;

    document.getElementById('inp-code').value = code;
    document.getElementById('inp-pin').value = pin;
    document.getElementById('inp-url').value = url;
    document.getElementById('inp-key').value = key;

    if (code && url && key) {
      saveCreds({ cloudUrl: url, cloudKey: key, schoolCode: code, pin });
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // دخول تلقائي سلس إذا وصل الوكيل عبر رابطه المباشر الكامل
    if (code && url && key && pin) {
      login(true);
    }
  }

  window.JDAWL_MOBILE = {
    login,
    logout,
    refreshNow,
    toggleCloudFields,
    selectPeriod,
    onSearch,
    mark,
    updateDetail,
    markRemainingPresent,
    requestWa
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap);
  else bootstrap();
})();
