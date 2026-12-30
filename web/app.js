/* 流水线控制台前端：无框架，hash 路由，所有数据来自 /api。 */
(() => {
  const $ = (sel, el = document) => el.querySelector(sel);
  const main = $('#main');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTs = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '');
  const fmtAgo = (ms) => {
    const m = Math.round(ms / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`;
  };
  const money = (n, status) => status === 'unknown' ? '未知' : `$${(Number(n) || 0).toFixed(2)}${status === 'partial' ? '（部分）' : ''}`;

  // markdown：仓库文档由流水线会话生成，仍不让内嵌 html 在控制台源下执行——html 块按文本显示
  if (window.marked) marked.use({ renderer: { html(t) { return esc(typeof t === 'string' ? t : t.text); } } });
  // 阶段工件开头是 --- 包起来的元数据块（ticket/stage/status/inputs…）：剥出来做成一行小字，不让它渲染成一坨粗体
  function splitFrontMatter(s) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(s || '');
    if (!m) return { meta: null, body: s || '' };
    const meta = [];
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      if (kv && kv[2] !== '' && kv[2] !== '[]') meta.push([kv[1], kv[2]]);
    }
    return { meta, body: s.slice(m[0].length) };
  }
  const mdRaw = (s) => (window.marked ? marked.parse(s || '') : `<pre>${esc(s)}</pre>`);
  const md = (s) => {
    const { meta, body } = splitFrontMatter(s);
    const head = meta?.length ? `<p class="meta">${meta.map(([k, v]) => `<span><b>${esc(k)}</b> ${esc(v)}</span>`).join('')}</p>` : '';
    return head + mdRaw(body);
  };
  // 日志里是 UTC（…Z），页面其他地方都是本地时间：显示前换成本地，免得同一件事差 8 小时
  const localizeIso = (text) => text.replace(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/g, (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-');
  });
  // 事件类型的中文名（时间线上不露内部名）
  const EVENT_LABEL = {
    'ticket.created': '建单', triage: '分诊', 'stage.start': '开始', 'stage.end': '完成', 'question.asked': '提问', 'question.answered': '已答',
    'gate.asked': '卡点', 'gate.answered': '已决', 'knowledge.stale': '知识复核', 'human.message': '人的补充', release: '上线', amend: '修正',
    rewind: '回退', pause: '暂停', resume: '继续', halt: '挂起', done: '收尾', error: '出错', 'card.lost': '卡片失效',
  };
  const EVENT_CLASS = { halt: 'bad', error: 'bad', 'gate.asked': 'warn', 'question.asked': 'warn', done: 'info', release: 'good', 'stage.end': 'good' };
  const plain = (s) => String(s ?? '').replace(/\*\*|__|`/g, '');
  const DOC_NAME = {
    '00-intake.md': '需求原文', '05-knowledge-hints.md': '知识提示', '06-glossary.md': '术语', '07-map-hint.md': '系统地图提示', '07-project-profile.md': '项目画像',
    '10-prd.md': 'PRD', '20-plan.md': '实现计划', '25-impl-report.md': '实现报告', '40-acceptance.md': '验收', '90-retro.md': '复盘', '92-suggestions.json': '沉淀建议',
    '93-terms.json': '新术语', '95-delivery.md': '交付文档', '96-knowledge.json': '知识条目', 'ledger.md': '台账', 'feedback.md': '反馈', 'prototype/index.html': '结果预览',
  };
  const docName = (f) => DOC_NAME[f] || (/^30-review-r(\d+)\.md$/.exec(f) ? `评审第 ${/^30-review-r(\d+)/.exec(f)[1]} 轮` : f);

  let toastTimer;
  function toast(msg, bad = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = `toast${bad ? ' bad' : ''}`;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), bad ? 6000 : 3000);
  }

  async function api(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
    if (r.status === 401) { location.reload(); throw new Error('未登录'); }
    const type = r.headers.get('content-type') || '';
    const body = type.includes('json') ? await r.json() : await r.text();
    if (!r.ok) throw new Error(body?.error || body || `HTTP ${r.status}`);
    return body;
  }
  const post = (p, b) => api(p, { method: 'POST', body: JSON.stringify(b || {}) });
  const put = (p, b) => api(p, { method: 'PUT', body: JSON.stringify(b || {}) });

  const stateClass = { 在跑: 'good', 挂起: 'bad', 闭环: 'info', 等人工: 'warn', 已暂停: '' };
  const reqClass = { 梳理中: 'info', 待确认: 'warn', 待排期: 'warn', 开发中: 'good', 已排期: 'good', 已转工单: 'good', 已交付: 'info', 重复: '', 搁置: '', 不做: '' };
  const pill = (s, cls) => `<span class="pill ${cls || ''}">${esc(s)}</span>`;

  // ---------- 总览 ----------
  const ATTN_CLASS = { 挂起: 'bad', 等回答: 'warn', 需求待确认: 'warn', 需求待排期: 'warn', 久未推进: '' };
  function attentionHtml(items) {
    if (!items.length) return '<div class="card muted">没有需要你处理的事。</div>';
    return `<div class="wrap"><table class="fixed"><colgroup><col style="width:7.5rem"><col style="width:6.5rem"><col><col style="width:6.5rem"></colgroup><tbody>
      ${items.map((a) => {
        const href = a.ref.startsWith('REQ-') ? `#/reqs/${a.ref}` : `#/tickets/${a.ref}`;
        return `<tr><td>${pill(a.kind, ATTN_CLASS[a.kind])}</td><td><a href="${href}">${esc(a.ref)}</a></td>
          <td><div>${esc(a.title || '')}</div><div class="muted small">${esc(plain(a.detail).slice(0, 120))}</div></td>
          <td class="muted">${a.since ? fmtAgo(Date.now() - Date.parse(a.since)) : ''}</td></tr>`;
      }).join('')}</tbody></table></div>`;
  }

  let overviewTimer;
  async function overview(refresh = false) {
    const o = await api('/api/overview');
    if (refresh && !$('#ovRoot')) return; // 已离开总览
    const rt = o.runtime;
    const fresh = rt && rt.ageSec < 30;
    const alive = o.daemon.alive;
    const doctorOut = refresh ? $('#doctorOut')?.outerHTML : null;
    const doctorBusy = refresh && $('#doctor')?.disabled;
    const notices = [
      o.stopPending ? '<div class="notice">停止信号已写入，daemon 会在空闲时退出，看门狗随后拉起。</div>' : '',
      o.reloadPending ? '<div class="notice">.env 热重载信号待 daemon 处理（10 秒内）。</div>' : '',
      rt && !fresh && alive ? '<div class="notice">心跳已过期但 pid 仍在：daemon 可能卡住，看看日志。</div>' : '',
    ].join('');
    main.innerHTML = `
      <div id="ovRoot" hidden></div>
      <div class="head"><h1>总览</h1><span class="aside">每 10 秒自动刷新 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}</span></div>
      ${notices ? `<div class="notices">${notices}</div>` : ''}
      <section class="sec"><h2>运行情况</h2>
      <div class="tiles">
        <div class="tile"><div class="k">daemon</div><div class="v"><span class="dot ${alive ? 'good' : 'bad'}"></span>${alive ? '在线' : '不在线'}</div>
          <div class="s">${rt ? `心跳 ${rt.ageSec} 秒前 · pid ${rt.pid} · 已运行 ${fmtAgo(Date.now() - rt.startedAt).replace('前', '')}` : '无心跳文件（daemon 尚未升级到带心跳的版本，或未启动）'}</div></div>
        <div class="tile"><div class="k">并发闸门</div><div class="v">${rt ? `${rt.concurrency.inUse}/${rt.concurrency.max}` : '–'}</div><div class="s">${rt?.concurrency.waiting ? `排队 ${rt.concurrency.waiting}` : '无排队'}</div></div>
        <div class="tile"><div class="k">在跑工单</div><div class="v">${o.tickets.running}</div><div class="s">${rt?.active.length ? esc(rt.active.join('、')) : '—'}</div></div>
        <div class="tile"><div class="k">待人回答</div><div class="v">${rt ? Object.values(rt.pending).reduce((s, l) => s + l.length, 0) : '–'}</div>
          <div class="s">${rt ? esc(Object.entries(rt.pending).map(([k, v]) => `${k}：${v.join('、')}`).join('；')) || '—' : ''}</div></div>
        <div class="tile"><div class="k">工单</div><div class="v">${o.tickets.total}</div><div class="s">挂起 ${o.tickets.halted} · 闭环 ${o.tickets.closed}</div></div>
        <div class="tile"><div class="k">需求池</div><div class="v">${o.reqs.open}</div><div class="s">进行中 / 共 ${o.reqs.total}</div></div>
        <div class="tile"><div class="k">今日阶段成本</div><div class="v">${money(o.todayCost, o.todayCostStatus)}</div><div class="s">${rt?.adhoc.count ? `本次运行临时执行 ${rt.adhoc.count} 次 · ${money(rt.adhoc.cost)}` : '—'}</div></div>
        <div class="tile"><div class="k">看门狗</div><div class="v">${o.watchdog ? `<span class="dot ${o.watchdog.ageSec < 300 ? 'good' : 'bad'}"></span>${o.watchdog.ageSec < 60 ? `${o.watchdog.ageSec} 秒前` : fmtAgo(o.watchdog.ageSec * 1000)}` : '–'}</div>
          <div class="s">${o.watchdog ? `上次巡检${o.watchdog.ageSec >= 300 ? '（超过 5 分钟没跑，查计划任务）' : ''}` : '未记录巡检（看门狗是旧版）'} · ${o.lastRestart ? `上次重启 ${fmtAgo(o.lastRestart.minutesAgo * 60000)}` : '无重启记录'}</div></div>
      </div>
      </section>
      <div class="split wide-left">
        <section class="sec"><h2>需要你处理（${o.attention.length}）</h2>${attentionHtml(o.attention)}</section>
        <section class="sec"><h2>体检</h2>
          <div class="card"><div class="row"><button id="doctor" ${doctorBusy ? 'disabled' : ''}>跑一次体检（零成本，约 20 秒）</button><span class="muted small">依赖、配置、连通性；不输出凭据值</span></div>${doctorOut || '<pre id="doctorOut" class="log short" hidden style="margin-top:.8rem"></pre>'}</div>
        </section>
      </div>`;
    $('#doctor').onclick = async (e) => {
      e.target.disabled = true;
      const out = () => $('#doctorOut'); // 自动刷新会重建 DOM，每次现取
      out().hidden = false;
      out().textContent = '运行中…';
      try {
        const r = await post('/api/doctor');
        out().textContent = r.lines.filter((l) => !/^\[(info|error)\]/.test(l)).join('\n') + `\n\n退出码 ${r.code}`;
      } catch (err) { out().textContent = `失败：${err.message}`; }
      if ($('#doctor')) $('#doctor').disabled = false;
    };
    if (!refresh) {
      clearInterval(overviewTimer);
      overviewTimer = setInterval(() => overview(true).catch(() => {}), 10_000);
      window.addEventListener('hashchange', () => clearInterval(overviewTimer), { once: true });
    }
  }

  // ---------- 效率与成本大盘 ----------
  function fmtSec(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return s >= 120 ? `${(s / 60).toFixed(1)}m` : `${s}s`;
  }
  function barToneBySec(sec) {
    if (!sec) return 'empty';
    if (sec < 60) return 'good';
    if (sec < 180) return 'warn';
    return 'bad';
  }
  function shortDay(dateKey) {
    return String(dateKey || '').slice(5);
  }
  async function analytics() {
    const days = Number(pref.get('analyticsDays', 7)) || 7;
    const project = String(pref.get('analyticsProject', '') || '');
    const qs = new URLSearchParams({ days: String(days) });
    if (project) qs.set('project', project);
    const data = await api(`/api/analytics?${qs.toString()}`);
    const s = data.summary;
    const t = s.telemetry;
    const daily = data.daily || [];
    const maxCost = Math.max(...daily.map((d) => d.costUsd), 0.01);
    const maxSec = Math.max(...daily.map((d) => d.avgSeconds), 1);
    const showLabelEvery = daily.length > 35 ? Math.ceil(daily.length / 12) : daily.length > 16 ? 2 : 1;

    const costBars = daily.map((d, i) => {
      const h = d.costUsd > 0 ? Math.max(4, Math.round((d.costUsd / maxCost) * 100)) : 2;
      const tip = `${d.date} · 成本 $${d.costUsd.toFixed(2)} · 交互 ${d.interactiveRuns} 次 · 快捷 ${d.shortcutRuns} 次 · 均耗时 ${d.avgSeconds}s`;
      const lbl = i % showLabelEvery === 0 || i === daily.length - 1 ? shortDay(d.date) : '';
      return `<div class="an-bar-col" title="${esc(tip)}">
        <div class="an-bar-val">${d.costUsd > 0 && daily.length <= 16 ? `$${d.costUsd.toFixed(1)}` : ''}</div>
        <div class="an-bar-track"><div class="an-bar ${d.costUsd > 0 ? 'accent' : 'empty'}" style="height:${h}%"></div></div>
        <div class="an-bar-lbl">${esc(lbl)}</div>
      </div>`;
    }).join('');

    const secBars = daily.map((d, i) => {
      const h = d.avgSeconds > 0 ? Math.max(4, Math.round((d.avgSeconds / maxSec) * 100)) : 2;
      const tip = `${d.date} · 均耗时 ${d.avgSeconds}s · P90 ${d.p90Seconds}s · 交互 ${d.interactiveRuns} 次`;
      const lbl = i % showLabelEvery === 0 || i === daily.length - 1 ? shortDay(d.date) : '';
      return `<div class="an-bar-col" title="${esc(tip)}">
        <div class="an-bar-val">${d.avgSeconds > 0 && daily.length <= 16 ? `${d.avgSeconds}s` : ''}</div>
        <div class="an-bar-track"><div class="an-bar ${barToneBySec(d.avgSeconds)}" style="height:${h}%"></div></div>
        <div class="an-bar-lbl">${esc(lbl)}</div>
      </div>`;
    }).join('');

    const projectOptions = ['<option value="">全部项目</option>']
      .concat((data.availableProjects || []).map((p) => `<option value="${esc(p)}" ${p === project ? 'selected' : ''}>${esc(p)}</option>`))
      .join('');

    const projectRows = (data.byProject || []).map((r) => `<tr>
      <td><b>${esc(r.project)}</b></td>
      <td class="num">${r.totalRuns} <span class="muted small">(${r.interactiveRuns}·${r.shortcutRuns})</span></td>
      <td class="num">${r.successRate.toFixed(1)}%${r.errorRuns ? ` <span class="pill bad">${r.errorRuns} 异常</span>` : ''}</td>
      <td class="num">${fmtSec(r.avgSeconds)}</td>
      <td class="num">${fmtSec(r.p90Seconds)}</td>
      <td class="num">${r.avgTurns}</td>
      <td class="num">$${r.totalCostUsd.toFixed(2)}</td>
      <td class="num">$${r.avgCostUsd.toFixed(2)}</td>
    </tr>`).join('') || '<tr><td colspan="8" class="muted">当前时间窗暂无执行记录</td></tr>';

    const expensiveRows = (data.topExpensiveRuns || []).map((r) => {
      const tags = [
        r.isError ? pill('异常', 'bad') : '',
        r.usedCaseMemory ? pill('案例命中', 'good') : '',
        r.turns >= 40 ? pill('40+轮', 'warn') : '',
      ].filter(Boolean).join(' ');
      return `<tr>
        <td class="muted small" style="white-space:nowrap">${esc(fmtTs(r.at))}</td>
        <td>${esc(r.project)}</td>
        <td><div class="clip">${esc(r.headline || r.command)}</div>${r.headline ? `<div class="muted small clip">${esc(r.command)}</div>` : ''}</td>
        <td class="num">${fmtSec(r.seconds)}</td>
        <td class="num">${r.turns}</td>
        <td class="num">$${r.costUsd.toFixed(2)}</td>
        <td>${tags || '<span class="muted small">—</span>'}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">当前时间窗暂无交互执行记录</td></tr>';

    const candidateCards = (data.shortcutCandidates || []).length
      ? `<div class="cards">${data.shortcutCandidates.map((c) => `<div class="card">
          <div class="row between"><h3>${esc(c.project)} / ${esc(c.label)}</h3>${pill(`${c.count} 次 · 可省 ${fmtSec(c.totalSeconds)}`, 'info')}</div>
          <p class="muted small" style="margin:.4rem 0">均耗时 ${fmtSec(c.avgSeconds)} · 均轮次 ${c.avgTurns} · 总成本 $${c.totalCostUsd.toFixed(2)} · 建议模式 <code>${esc(c.suggestedMode)}</code></p>
          ${c.verifiedHints?.length ? `<p class="small" style="margin:.3rem 0">已核实线索：${c.verifiedHints.map((h) => `<code>${esc(h)}</code>`).join('、')}</p>` : ''}
          <details class="pg-csv"><summary>查看 <code>shortcuts.json</code> 草案</summary><pre style="margin-top:.5rem">${esc(JSON.stringify(c.draftConfig, null, 2))}</pre></details>
        </div>`).join('')}</div>`
      : '<div class="card muted">当前窗口暂无达到推荐门槛的高频慢查询候选（需要重复 ≥2 次且累计耗时 ≥120s）。</div>';

    main.innerHTML = `
      <div class="head">
        <h1>业务效率与成本大盘</h1>
        <div class="row" style="gap:.5rem">
          <div class="an-seg">
            ${[7, 14, 30, 90].map((d) => `<button type="button" data-days="${d}" class="${d === data.days ? 'on' : ''}">近 ${d} 天</button>`).join('')}
          </div>
          <select id="anProject" style="width:auto;min-width:9rem">${projectOptions}</select>
          <button type="button" id="anRefresh">刷新</button>
        </div>
      </div>
      <section class="sec"><h2>核心指标（更新于 ${esc(new Date(data.generatedAt).toLocaleTimeString('zh-CN', { hour12: false }))}）</h2>
        <div class="tiles">
          <div class="tile"><div class="k">总执行次数</div><div class="v">${s.totalRuns}</div><div class="s">交互 ${s.interactiveRuns} · 快捷 ${s.shortcutRuns}（占比 ${s.shortcutShare.toFixed(1)}%）</div></div>
          <div class="tile"><div class="k">交付成功率</div><div class="v">${s.totalRuns ? `${s.successRate.toFixed(1)}%` : '–'}</div><div class="s">成功 ${s.succeededRuns} · 异常 ${s.errorRuns}</div></div>
          <div class="tile"><div class="k">交互均耗时 / P90</div><div class="v">${s.interactiveRuns ? `${fmtSec(s.avgInteractiveSeconds)} / ${fmtSec(s.p90InteractiveSeconds)}` : '–'}</div><div class="s">P50 中位 ${s.interactiveRuns ? fmtSec(s.p50InteractiveSeconds) : '–'}</div></div>
          <div class="tile"><div class="k">区间总成本</div><div class="v">$${s.totalCostUsd.toFixed(2)}</div><div class="s">交互均价 ${s.interactiveRuns ? `$${s.avgInteractiveCostUsd.toFixed(2)}` : '–'}</div></div>
          <div class="tile"><div class="k">交互平均轮次</div><div class="v">${s.interactiveRuns ? s.avgInteractiveTurns : '–'}</div><div class="s">≥16 轮占比 ${s.heavyTurnsRate.toFixed(1)}%</div></div>
          <div class="tile"><div class="k">进度卡原位率</div><div class="v">${t.progressCardsSent ? `${t.progressPatchRate.toFixed(1)}%` : '–'}</div><div class="s">发卡 ${t.progressCardsSent} · 原位 ${t.progressPatchSuccess} · 降级 ${t.progressPatchFallback}</div></div>
          <div class="tile"><div class="k">稳定性防线</div><div class="v">${t.rolloverTriggered} / ${t.maxTurnsRescued}</div><div class="s">会话轮转 / 超轮次抢救</div></div>
          <div class="tile"><div class="k">案例记忆命中</div><div class="v">${s.caseMemoryHitCount}</div><div class="s">0ms 本地历史诊断召回</div></div>
        </div>
      </section>
      <div class="split even">
        <section class="sec"><h2>每日成本趋势（USD）</h2><div class="card an-chart"><div class="an-bars">${costBars}</div></div></section>
        <section class="sec"><h2>每日交互均耗时（秒 · 绿&lt;60 / 橙&lt;180 / 红≥180）</h2><div class="card an-chart"><div class="an-bars">${secBars}</div></div></section>
      </div>
      <section class="sec"><h2>按项目拆解</h2>
        <div class="wrap"><table><thead><tr><th>项目</th><th class="num">总次数（交互·快捷）</th><th class="num">成功率</th><th class="num">均耗时</th><th class="num">P90</th><th class="num">均轮次</th><th class="num">总成本</th><th class="num">交互均价</th></tr></thead><tbody>${projectRows}</tbody></table></div>
      </section>
      <section class="sec"><h2>高成本与慢查询 Top 10</h2>
        <div class="wrap"><table class="fixed"><colgroup><col style="width:10.5rem"><col style="width:7.5rem"><col><col style="width:5rem"><col style="width:4.5rem"><col style="width:5.5rem"><col style="width:9.5rem"></colgroup>
        <thead><tr><th>时间</th><th>项目</th><th>指令摘要</th><th class="num">耗时</th><th class="num">轮次</th><th class="num">成本</th><th>标记</th></tr></thead><tbody>${expensiveRows}</tbody></table></div>
      </section>
      <section class="sec"><h2>快捷脚本固化候选（可从高频慢查询降为 0ms）</h2>${candidateCards}</section>
    `;

    main.querySelectorAll('[data-days]').forEach((btn) => {
      btn.onclick = () => { pref.set('analyticsDays', Number(btn.dataset.days)); analytics(); };
    });
    $('#anProject').onchange = (e) => { pref.set('analyticsProject', e.target.value); analytics(); };
    $('#anRefresh').onclick = () => analytics();
  }

  // ---------- 权限管控（RBAC + 可选日预算） ----------
  const RBAC_ROLE_CN = {
    admin: '管理员（全权限）',
    developer: '研发 / 项目负责人',
    operator: '业务运营',
    viewer: '受限访客',
  };
  const RBAC_MODE_CN = {
    off: '关闭（全放行）',
    audit: '影子审计（仅记录不拦截）',
    enforced: '强制拦截',
  };
  const RBAC_STAGE_CN = { command: '指令', project: '项目', scope: '敏感域', budget: '日预算', outbox: '出件箱' };
  const RBAC_OUTCOME_CLS = { denied: 'bad', 'shadow-allow': 'warn', 'outbox-blocked': 'bad' };
  const RBAC_OUTCOME_CN = { denied: '已拦截', 'shadow-allow': '影子命中', 'outbox-blocked': '出件箱拦截' };

  async function rbac() {
    const res = await api('/api/rbac');
    let cfg = structuredClone(res.configuration);
    const projectsList = res.projects || [];
    const people = res.people || [];
    const audit = res.audit || [];
    const peopleById = new Map(people.map((p) => [p.openId, p.name || p.openId]));

    const draw = () => {
      const scopeChips = (u, idx) => cfg.scopes.map((s) => {
        const checked = (u.allowedScopes || []).includes(s.id);
        return `<label class="rbac-chip"><input type="checkbox" data-u-scope="${idx}" data-sid="${esc(s.id)}" ${checked ? 'checked' : ''} ${u.role === 'admin' ? 'disabled checked' : ''}>${esc(s.label)}</label>`;
      }).join('');

      const projectChips = (u, idx) => {
        const all = u.allowedProjects === '*';
        const selected = Array.isArray(u.allowedProjects) ? u.allowedProjects : [];
        return `<label class="rbac-chip"><input type="checkbox" data-u-proj-all="${idx}" ${all ? 'checked' : ''}>全部</label>` +
          (all ? '' : projectsList.map((pr) => `<label class="rbac-chip"><input type="checkbox" data-u-proj="${idx}" data-pid="${esc(pr.alias)}" ${selected.includes(pr.alias) ? 'checked' : ''}>${esc(pr.alias)}</label>`).join(''));
      };

      const userRows = cfg.users.length
        ? cfg.users.map((u, i) => `<tr>
            <td>
              <input type="text" data-u-name="${i}" value="${esc(u.name || '')}" placeholder="姓名备注">
              <div class="mono muted small" style="margin-top:.2rem">${esc(u.openId)}</div>
            </td>
            <td>
              <select data-u-role="${i}">
                ${Object.entries(RBAC_ROLE_CN).map(([k, lbl]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
              </select>
            </td>
            <td><div class="rbac-chips">${projectChips(u, i)}</div></td>
            <td><div class="rbac-chips">${scopeChips(u, i)}</div></td>
            <td>
              <input type="number" min="0.01" step="0.5" data-u-budget="${i}" value="${u.dailyBudgetUsd ?? ''}" placeholder="跟随全局" ${u.unlimitedBudget || u.role === 'admin' ? 'disabled' : ''}>
              <label class="rbac-chip" style="margin-top:.25rem"><input type="checkbox" data-u-unlimited="${i}" ${u.unlimitedBudget || u.role === 'admin' ? 'checked' : ''} ${u.role === 'admin' ? 'disabled' : ''}>不限额</label>
            </td>
            <td>
              <div class="row" style="gap:.4rem">
                <label class="rbac-chip"><input type="checkbox" data-u-enabled="${i}" ${u.enabled !== false ? 'checked' : ''}>启用</label>
                <button type="button" class="danger" data-u-del="${i}">移除</button>
              </div>
            </td>
          </tr>`).join('')
        : '<tr><td colspan="6" class="muted">暂未登记专属成员，所有群成员按「默认角色」与「全局默认日限额」执行。</td></tr>';

      const scopeCards = cfg.scopes.map((s, i) => `<div class="card">
        <div class="row between" style="margin-bottom:.6rem">
          <div class="row" style="gap:.5rem"><label class="rbac-chip"><b>${esc(s.label)}</b></label><code class="muted small">${esc(s.id)}</code></div>
          <label class="rbac-chip"><input type="checkbox" data-s-enabled="${i}" ${s.enabled ? 'checked' : ''}>启用</label>
        </div>
        ${s.description ? `<p class="muted small" style="margin:0 0 .6rem">${esc(s.description)}</p>` : ''}
        <label class="small muted">前置意图拦截正则（每行一条）</label>
        <textarea class="mono" rows="2" data-s-intent="${i}">${esc((s.intentPatterns || []).join('\n'))}</textarea>
        <label class="small muted" style="display:block;margin-top:.55rem">出件箱受限列名（逗号或换行分隔）</label>
        <textarea class="mono" rows="2" data-s-cols="${i}">${esc((s.blockedColumns || []).join(', '))}</textarea>
        <div class="row" style="margin-top:.55rem;gap:.5rem">
          <label class="small muted" style="white-space:nowrap">DB Profile（可选）</label>
          <input type="text" class="mono" data-s-db="${i}" value="${esc(s.dbProfile || '')}" placeholder="如 readonly_finance">
        </div>
      </div>`).join('');

      const auditRows = audit.length
        ? audit.map((a) => `<tr>
            <td class="muted small" style="white-space:nowrap">${esc(fmtTs(a.at))}</td>
            <td>${pill(RBAC_OUTCOME_CN[a.outcome] || a.outcome, RBAC_OUTCOME_CLS[a.outcome])}</td>
            <td><div>${esc(peopleById.get(a.sender) || a.sender)}</div><div class="mono muted small">${esc(a.sender)}</div></td>
            <td>${esc(a.project || '—')}</td>
            <td>${esc(RBAC_STAGE_CN[a.stage] || a.stage)} · <code class="small">${esc(a.rule)}</code></td>
            <td><div class="clip">${esc(a.excerpt || '')}</div></td>
            <td>${cfg.users.some((u) => u.openId === a.sender) ? '<span class="muted small">已登记</span>' : `<button type="button" data-audit-add="${esc(a.sender)}">+ 授权</button>`}</td>
          </tr>`).join('')
        : '<tr><td colspan="7" class="muted">暂无权限拦截或影子审计记录。</td></tr>';

      const peopleOpts = ['<option value="">从群成员中选择…</option>']
        .concat(people.filter((p) => !cfg.users.some((u) => u.openId === p.openId)).map((p) => `<option value="${esc(p.openId)}">${esc(p.name ? `${p.name}（${p.openId}）` : p.openId)}</option>`))
        .join('');

      main.innerHTML = `
        <div class="head"><h1>权限管控（RBAC）</h1><span class="aside">版本 v${cfg.revision}${cfg.updatedAt ? ` · 更新于 ${esc(fmtTs(cfg.updatedAt))}` : ''} · 保存后 daemon 秒级热生效</span></div>
        <section class="sec"><h2>全局策略</h2>
          <div class="card">
            <div class="form">
              <label for="rbacMode">运行模式</label>
              <select id="rbacMode">${Object.entries(RBAC_MODE_CN).map(([k, lbl]) => `<option value="${k}" ${cfg.mode === k ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}</select>
              <div class="desc">推荐先切「影子审计」观察 1～2 天确认无误判，再切「强制拦截」。默认「关闭」对老部署零影响。</div>
              <label for="rbacDefaultRole">未登记成员默认角色</label>
              <select id="rbacDefaultRole">${Object.entries(RBAC_ROLE_CN).map(([k, lbl]) => `<option value="${k}" ${cfg.defaultRole === k ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}</select>
              <label for="rbacDefaultBudget">全局默认单人日限额（USD）</label>
              <input id="rbacDefaultBudget" type="number" min="0.01" step="1" value="${cfg.defaultDailyBudgetUsd ?? ''}" placeholder="留空表示不限额">
              <div class="desc">仅限制消耗大模型额度的交互提问（北京时间 00:00 清零），不中断在跑任务，快捷报表与转需求/报故障永远可用。</div>
              <label for="rbacDefaultDb">默认 DB Profile（可选）</label>
              <input id="rbacDefaultDb" class="mono" type="text" value="${esc(cfg.defaultDbProfile || '')}" placeholder="如 readonly_public">
            </div>
          </div>
        </section>
        <section class="sec"><h2>成员专属授权</h2>
          <div class="card" style="margin-bottom:.75rem">
            <div class="row" style="gap:.6rem">
              <select id="rbacPickPerson" style="width:auto;min-width:16rem">${peopleOpts}</select>
              <input id="rbacManualOpenId" class="mono" type="text" style="width:auto;min-width:16rem" placeholder="或直接输入 open_id（ou_xxx）">
              <button type="button" id="rbacAddUser">+ 添加成员</button>
            </div>
            ${res.peopleNote ? `<p class="muted small" style="margin:.45rem 0 0">${esc(res.peopleNote)}</p>` : ''}
          </div>
          <div class="wrap"><table><thead><tr><th style="width:13rem">成员</th><th style="width:10.5rem">角色</th><th style="width:11rem">可访问项目</th><th>特批放行敏感域</th><th style="width:9.5rem">个人日限额</th><th style="width:9rem">操作</th></tr></thead><tbody>${userRows}</tbody></table></div>
        </section>
        <section class="sec">
          <div class="row between" style="margin-bottom:.6rem"><h2 style="margin:0">敏感数据域规则（${cfg.scopes.length} 组）</h2><button type="button" id="rbacAddScope">+ 新增自定义域</button></div>
          <div class="cards">${scopeCards}</div>
        </section>
        <section class="sec"><h2>近期权限审计台账（${audit.length}）</h2>
          <div class="wrap"><table class="fixed"><colgroup><col style="width:10.5rem"><col style="width:6.2rem"><col style="width:12rem"><col style="width:7.5rem"><col style="width:13rem"><col><col style="width:6.2rem"></colgroup>
          <thead><tr><th>时间</th><th>结果</th><th>提问人</th><th>项目</th><th>命中规则</th><th>请求摘要</th><th>快捷操作</th></tr></thead><tbody>${auditRows}</tbody></table></div>
        </section>
        <div class="savebar"><button type="button" class="primary" id="rbacSave">保存权限策略</button><button type="button" id="rbacReload">放弃改动并刷新</button><span class="muted small">保存后无需重启 daemon，下一条消息立即生效</span></div>
      `;

      $('#rbacMode').onchange = (e) => { cfg.mode = e.target.value; };
      $('#rbacDefaultRole').onchange = (e) => { cfg.defaultRole = e.target.value; };
      $('#rbacDefaultBudget').oninput = (e) => { cfg.defaultDailyBudgetUsd = e.target.value === '' ? null : Number(e.target.value); };
      $('#rbacDefaultDb').oninput = (e) => { cfg.defaultDbProfile = e.target.value.trim() || undefined; };

      $('#rbacAddUser').onclick = () => {
        const oid = ($('#rbacManualOpenId').value || $('#rbacPickPerson').value || '').trim();
        if (!oid) return toast('请先选择群成员或输入 open_id', true);
        if (cfg.users.some((u) => u.openId === oid)) return toast('该成员已在授权表中', true);
        cfg.users.push({
          openId: oid,
          name: peopleById.get(oid) && peopleById.get(oid) !== oid ? peopleById.get(oid) : '',
          role: cfg.defaultRole || 'operator',
          allowedProjects: '*',
          allowedScopes: [],
          dailyBudgetUsd: null,
          unlimitedBudget: false,
          enabled: true,
        });
        draw();
      };
      $('#rbacAddScope').onclick = () => {
        const id = `custom_${cfg.scopes.length + 1}`;
        cfg.scopes.push({ id, label: `自定义敏感域 ${cfg.scopes.length + 1}`, enabled: true, intentPatterns: [], blockedColumns: [] });
        draw();
      };

      main.querySelectorAll('[data-u-name]').forEach((el) => { el.oninput = () => { cfg.users[Number(el.dataset.uName)].name = el.value; }; });
      main.querySelectorAll('[data-u-role]').forEach((el) => { el.onchange = () => { cfg.users[Number(el.dataset.uRole)].role = el.value; draw(); }; });
      main.querySelectorAll('[data-u-budget]').forEach((el) => { el.oninput = () => { cfg.users[Number(el.dataset.uBudget)].dailyBudgetUsd = el.value === '' ? null : Number(el.value); }; });
      main.querySelectorAll('[data-u-unlimited]').forEach((el) => {
        el.onchange = () => {
          const u = cfg.users[Number(el.dataset.uUnlimited)];
          u.unlimitedBudget = el.checked;
          if (el.checked) u.dailyBudgetUsd = null;
          draw();
        };
      });
      main.querySelectorAll('[data-u-enabled]').forEach((el) => { el.onchange = () => { cfg.users[Number(el.dataset.uEnabled)].enabled = el.checked; }; });
      main.querySelectorAll('[data-u-del]').forEach((el) => { el.onclick = () => { cfg.users.splice(Number(el.dataset.uDel), 1); draw(); }; });
      main.querySelectorAll('[data-u-proj-all]').forEach((el) => {
        el.onchange = () => {
          cfg.users[Number(el.dataset.uProjAll)].allowedProjects = el.checked ? '*' : projectsList.map((p) => p.alias);
          draw();
        };
      });
      main.querySelectorAll('[data-u-proj]').forEach((el) => {
        el.onchange = () => {
          const u = cfg.users[Number(el.dataset.uProj)];
          const set = new Set(Array.isArray(u.allowedProjects) ? u.allowedProjects : []);
          if (el.checked) set.add(el.dataset.pid); else set.delete(el.dataset.pid);
          u.allowedProjects = [...set];
        };
      });
      main.querySelectorAll('[data-u-scope]').forEach((el) => {
        el.onchange = () => {
          const u = cfg.users[Number(el.dataset.uScope)];
          const set = new Set(u.allowedScopes || []);
          if (el.checked) set.add(el.dataset.sid); else set.delete(el.dataset.sid);
          u.allowedScopes = [...set];
        };
      });

      main.querySelectorAll('[data-s-enabled]').forEach((el) => { el.onchange = () => { cfg.scopes[Number(el.dataset.sEnabled)].enabled = el.checked; }; });
      main.querySelectorAll('[data-s-intent]').forEach((el) => { el.oninput = () => { cfg.scopes[Number(el.dataset.sIntent)].intentPatterns = el.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean); }; });
      main.querySelectorAll('[data-s-cols]').forEach((el) => { el.oninput = () => { cfg.scopes[Number(el.dataset.sCols)].blockedColumns = el.value.split(/[\r\n,，]+/).map((x) => x.trim()).filter(Boolean); }; });
      main.querySelectorAll('[data-s-db]').forEach((el) => { el.oninput = () => { cfg.scopes[Number(el.dataset.sDb)].dbProfile = el.value.trim() || undefined; }; });
      main.querySelectorAll('[data-audit-add]').forEach((el) => {
        el.onclick = () => {
          const oid = el.dataset.auditAdd;
          if (!cfg.users.some((u) => u.openId === oid)) {
            cfg.users.push({ openId: oid, name: peopleById.get(oid) !== oid ? peopleById.get(oid) : '', role: 'operator', allowedProjects: '*', allowedScopes: [], dailyBudgetUsd: null, unlimitedBudget: false, enabled: true });
            draw();
          }
        };
      });

      $('#rbacReload').onclick = () => rbac();
      $('#rbacSave').onclick = async () => {
        try {
          const saved = await put('/api/rbac', { revision: cfg.revision, configuration: cfg });
          cfg = saved;
          toast(`权限策略已保存（v${saved.revision}），daemon 自动热生效`);
          draw();
        } catch (err) {
          toast(err.message, true);
        }
      };
    };

    draw();
  }

  // ---------- 任务 ----------
  // 需处理的排前面：挂起 → 等人工 → 已暂停 → 在跑 → 闭环；同档内最近有动静的在前
  const STATE_RANK = { 挂起: 0, 等人工: 1, 已暂停: 2, 在跑: 3, 闭环: 4 };
  const pref = {
    get(k, d) { try { const v = localStorage.getItem(`console.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(`console.${k}`, JSON.stringify(v)); } catch { /* 无痕模式 */ } },
  };
  async function tickets() {
    const all = await api('/api/tickets');
    const showClosed = pref.get('showClosed', false);
    const rows = all.filter((r) => showClosed || r.state !== '闭环')
      .sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || (b.lastAt || '').localeCompare(a.lastAt || ''));
    const closedN = all.filter((r) => r.state === '闭环').length;
    const groups = new Map();
    for (const r of rows) groups.set(r.project || '未归属', [...(groups.get(r.project || '未归属') || []), r]);
    const table = (list) => `<div class="wrap"><table class="fixed"><colgroup><col style="width:6rem"><col><col style="width:7rem"><col style="width:6rem"><col style="width:6rem"><col style="width:6.5rem"></colgroup>
      <thead><tr><th>工单</th><th>需求 / 最近</th><th>阶段</th><th>状态</th><th class="num">成本</th><th>动静</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td><a href="#/tickets/${esc(r.ticket)}">${esc(r.ticket)}</a></td>
        <td><div class="clip">${esc(r.title || '')}</div><div class="muted small clip">${esc(plain(r.waiting || ''))}</div></td>
        <td>${esc(r.stage)}</td><td>${pill(r.state, stateClass[r.state])}</td><td class="num">${money(r.cost, r.costStatus)}</td>
        <td class="muted">${r.lastAt ? fmtAgo(Date.now() - Date.parse(r.lastAt)) : '—'}</td></tr>`).join('')}
      </tbody></table></div>`;
    main.innerHTML = `<div class="head"><h1>任务</h1>
        <label class="row small" style="gap:.4rem"><input type="checkbox" id="showClosed" style="width:auto" ${showClosed ? 'checked' : ''}>显示已闭环（${closedN}）</label></div>` +
      (rows.length ? [...groups.entries()].map(([p, list]) => `<section class="sec"><h2>${esc(p)}（${list.length}）</h2>${table(list)}</section>`).join('') : `<p class="muted">${all.length ? '没有未闭环的工单。' : '暂无工单'}</p>`);
    $('#showClosed').onchange = (e) => { pref.set('showClosed', e.target.checked); tickets(); };
  }

  async function ticket(id) {
    const d = await api(`/api/tickets/${encodeURIComponent(id)}`);
    const st = d.snapshot;
    const state = d.state;
    const closed = state === '闭环';
    // 预览与控制台同在 web 服务里，同源相对链接即可
    const docLink = (f) => f === 'prototype/index.html'
      ? `<a href="/preview/${esc(id)}/" target="_blank" rel="noopener">${esc(docName(f))} ↗</a>`
      : `<a href="#/docs/${esc(st?.project || '')}/${esc(id)}/${esc(f)}" title="${esc(f)}">${esc(docName(f))}</a>`;
    const notices = [
      st?.haltedReason ? `<div class="notice bad">挂起：${esc(st.haltedReason)}</div>` : '',
      st?.pendingGate ? `<div class="notice">待答卡点 ${esc(st.pendingGate.gate)}：${esc(plain(st.pendingGate.summary))}</div>` : '',
      d.pending.length ? `<div class="notice">等回答：${esc(d.pending.join('、'))}</div>` : '',
    ].join('');
    main.innerHTML = `
      <div class="head"><h1>${esc(id)} ${pill(state, stateClass[state])}</h1><a class="aside" href="#/tickets">← 任务列表</a></div>
      ${d.title ? `<p class="lead">${esc(d.title)}</p>` : ''}
      <div class="split">
        <div class="stack">
          <section class="sec"><h2>各阶段会话（${st?.runs.length || 0}）</h2>
            <div class="wrap"><table><thead><tr><th>时间</th><th>阶段</th><th>模型</th><th class="num">轮数</th><th class="num">成本</th><th>结果</th><th>参数</th></tr></thead><tbody>
            ${(st?.runs || []).map((r) => `<tr><td class="muted">${fmtTs(r.startedAt)}</td><td>${esc(r.stage)}</td><td>${esc(r.model ? r.model + (r.modelSource === 'cli' ? '（启动时报告）' : '') : (r.modelSource === 'cli' ? '跟随 CLI（未报告）' : ''))}</td><td class="num">${r.turns}</td><td class="num">${money(r.costUsd, r.costStatus)}</td><td>${esc(r.status)}${r.verdict ? ` · ${esc(r.verdict)}` : ''}</td><td class="mono">${esc(r.extraArgs || '')}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">尚无</td></tr>'}
            </tbody></table></div>
          </section>
          <section class="sec"><h2>时间线（${d.events.length}）</h2>
            <ul class="timeline">${d.events.slice().reverse().map((e) => `<li><span class="ts">${fmtTs(e.ts).slice(5)}</span><span>${pill(EVENT_LABEL[e.type] || e.type, EVENT_CLASS[e.type])} ${esc(plain(e.summary))}</span></li>`).join('')}</ul>
          </section>
        </div>
        <aside class="stack">
          ${notices ? `<div class="notices">${notices}</div>` : ''}
          ${closed ? '' : `<div class="card stack" style="gap:.75rem">
            <div class="actions"><button id="resume" class="primary">继续</button><button id="pause">暂停（阶段边界停住）</button><button id="switchExecution">切换执行配置</button></div>
            <span class="muted small">${st?.haltedReason ? '挂起通常需要人先拍板（如评审仲裁）。点继续会清掉挂起标记并由 daemon 重新接手，结果发到群里。' : '由 daemon 接手并在群里回话；卡点卡原样重发，问题卡重新提问。'}</span>
          </div>`}
          <div class="tiles two">
            <div class="tile"><div class="k">项目</div><div class="v">${esc(st?.project || '?')}</div><div class="s">${esc(st?.lane === 'fast' ? '快车道' : '全流水线')}</div></div>
            <div class="tile"><div class="k">${closed ? '最后阶段' : '下一阶段'}</div><div class="v">${esc(st?.cursor || '?')}</div><div class="s">${st?.pendingReverify ? `修完回到 ${esc(st.pendingReverify)} 复验` : ''}</div></div>
            <div class="tile"><div class="k">累计成本</div><div class="v">${money(d.cost, d.costStatus)}</div><div class="s">${st?.runs.length || 0} 次会话</div></div>
            <div class="tile"><div class="k">修复轮</div><div class="v">${st ? st.reviewFixRounds + st.acceptanceFixRounds : '–'}</div><div class="s">${st ? `评审打回 ${st.reviewFixRounds} 次 · 验收打回 ${st.acceptanceFixRounds} 次` : ''}</div></div>
          </div>
          <div class="tile"><div class="k">分支</div><div class="mono" style="margin-top:.2rem;overflow-wrap:anywhere">${esc(st?.branch || '—')}</div><div class="s">${st?.isWorktree ? 'worktree' : ''}</div></div>
          <section class="sec"><h2>文档（${d.docs.length}）</h2>
            <div class="card"><p class="doclinks">${d.docs.length ? d.docs.map(docLink).join('') : '<span class="muted">无工件目录</span>'}</p>
            ${d.docsFromBranch ? `<p class="muted small" style="margin:.6rem 0 0">部分文档只在分支 <code>${esc(d.docsFromBranch)}</code> 上，已从分支读取。</p>` : ''}</div>
          </section>
        </aside>
      </div>`;
    if (closed) return;
    $('#pause').onclick = async () => { try { const r = await post(`/api/tickets/${encodeURIComponent(id)}/pause`); toast(r.note); ticket(id); } catch (e) { toast(e.message, true); } };
    $('#resume').onclick = async () => {
      if (st?.haltedReason && !confirm(`${id} 挂起原因：${st.haltedReason}\n\n确定已处理，让 daemon 继续？`)) return;
      try { const r = await post(`/api/tickets/${encodeURIComponent(id)}/resume`); toast(r.note); } catch (e) { toast(e.message, true); }
    };
    $('#switchExecution').onclick = async () => {
      const reason = prompt('将使用执行配置页面中该项目的当前选择，在下一阶段边界生效。当前阶段及重试保留原配置。请输入原因：');
      if (!reason?.trim()) return;
      try {
        const view = await api('/api/agents');
        const r = await post(`/api/tickets/${encodeURIComponent(id)}/execution`, { revision: view.configuration.revision, reason });
        toast(r.note);
      } catch (e) { toast(e.message, true); }
    };
  }

  // ---------- 需求 ----------
  const reqStates = ['梳理中', '待确认', '待排期', '开发中', '已排期', '已转工单', '已交付', '重复', '搁置', '不做'];
  function formatPersonName(id, byId) {
    if (!id) return '';
    const hit = byId.get(id);
    if (hit?.name) return hit.name;
    return id.startsWith('ou_') && id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
  }

  async function reqs() {
    const [list, people, projects] = await Promise.all([
      api('/api/reqs'),
      api('/api/people').catch(() => ({ people: [] })),
      api('/api/projects').catch(() => ({ projects: [] })),
    ]);
    const byId = new Map((people.people || []).map((p) => [p.openId, p]));
    if (!list.length) {
      main.innerHTML = `<div class="head"><h1>需求池</h1><span class="aside">共 0 条</span></div>
        <div class="card" style="max-width:60rem">
          <h3>还没有需求</h3>
          <p>在群里说「我想提个需求…」或发 <code>/req 一句话</code>，机器人会在话题里和你梳理清楚，产出《需求说明》。</p>
          <p class="muted small">流转：梳理中 → 待确认（提出人确认说明）→ 待排期（负责人排期）→ 已排期 → 已转工单 → 已交付；也可能被标为重复、搁置或不做。</p>
        </div>`;
      return;
    }
    const assignees = [...new Set(list.map((r) => r.assignee).filter(Boolean))];
    main.innerHTML = `<div class="head"><h1>需求池</h1><span class="aside">共 ${list.length} 条</span></div>
      <div class="row">
        <label>项目 <select id="reqProject"><option value="">全部</option>${(projects.projects || []).map((p) => `<option>${esc(p.alias)}</option>`).join('')}</select></label>
        <label>状态 <select id="reqState"><option value="">全部</option>${reqStates.map((s) => `<option>${esc(s)}</option>`).join('')}</select></label>
        <label>处理人 <select id="reqAssignee"><option value="">全部</option><option value="__none">未分配</option>${assignees.map((a) => `<option value="${esc(a)}">${esc(formatPersonName(a, byId))}</option>`).join('')}</select></label>
      </div>
      <div id="reqRows"></div>`;
    const draw = () => {
      const pVal = $('#reqProject').value;
      const sVal = $('#reqState').value;
      const aVal = $('#reqAssignee').value;
      const filtered = list.slice().reverse().filter((r) =>
        (!pVal || r.project === pVal) &&
        (!sVal || r.status === sVal) &&
        (!aVal || (aVal === '__none' ? !r.assignee : r.assignee === aVal)),
      );
      $('#reqRows').innerHTML = `<div class="wrap"><table><thead><tr><th>需求</th><th>项目</th><th>标题</th><th>状态</th><th>提出人</th><th>处理人</th><th>拆分</th><th>工单</th><th>更新</th></tr></thead><tbody>
        ${filtered.map((r) => `<tr><td><a href="#/reqs/${esc(r.id)}">${esc(r.id)}</a></td><td>${esc(r.project)}</td><td>${esc(r.title)}${r.card ? `<div class="muted small">${esc(r.card.expected)}</div>` : ''}</td><td>${pill(r.status, reqClass[r.status])}<div class="muted small">${esc(r.processing || '')}</div></td>
          <td title="${esc(r.requester || '')}">${r.requester ? esc(formatPersonName(r.requester, byId)) : '<span class="muted">—</span>'}</td>
          <td title="${esc(r.assignee || '')}">${r.assignee ? esc(formatPersonName(r.assignee, byId)) : pill('未分配', 'warn')}</td>
          <td>${r.splits?.length || ''}</td><td>${(r.tickets || []).map((t) => `<a href="#/tickets/${esc(t)}">${esc(t)}</a>`).join(' ')}</td><td class="muted">${fmtAgo(Date.now() - Date.parse(r.updatedAt))}</td></tr>`).join('')}
        </tbody></table></div>`;
    };
    ['reqProject', 'reqState', 'reqAssignee'].forEach((id) => { $('#' + id).onchange = draw; });
    draw();
  }

  async function req(id) {
    const [r, people] = await Promise.all([
      api(`/api/reqs/${encodeURIComponent(id)}`),
      api('/api/people').catch(() => ({ people: [] })),
    ]);
    const byId = new Map((people.people || []).map((p) => [p.openId, p]));
    const personOptionLabel = (p) => `${p.name || '（未知姓名）'}${p.messages ? ` · 最近 @机器人 ${p.messages} 次` : ''}`;
    main.innerHTML = `
      <div class="head"><h1>${esc(r.id)} ${pill(r.status, reqClass[r.status])}</h1><a class="aside" href="#/reqs">← 需求池</a></div>
      <p class="lead">${esc(r.title)}</p>
      <p class="muted">${esc(r.processing || '历史需求')} · ${r.confirmedRevision && r.confirmedRevision === r.revision ? `第 ${r.revision} 版已确认` : `系统提炼 · 第 ${r.revision || 0} 版未确认`}</p>
      ${r.processingError ? `<div class="notice">${esc(r.processingError)}</div>` : ''}
      <datalist id="reqPeopleList">${(people.people || []).map((p) => `<option value="${esc(p.openId)}">${esc(personOptionLabel(p))}</option>`).join('')}</datalist>
      <div class="split">
        <div class="stack">
          <section class="sec"><h2>需求说明</h2>
            <div class="card doc">${r.brief ? md(r.brief) : '<span class="muted">已收录，等待提炼产品摘要。原始反馈保留在下方。</span>'}</div>
          </section>
          <details class="sec"><summary>原始反馈与补充（追溯）</summary>
            <div class="card"><pre>${esc(r.raw)}</pre>${(r.supplements || []).map(s => `<p class="muted">${fmtTs(s.at)}</p><pre>${esc(s.text)}</pre>`).join('')}</div>
          </details>
        </div>
        <aside class="stack">
          ${r.note || r.dupOf ? `<div class="notices">${r.note ? `<div class="notice">${esc(r.note)}</div>` : ''}${r.dupOf ? `<div class="notice">并入 <a href="#/reqs/${esc(r.dupOf)}">${esc(r.dupOf)}</a></div>` : ''}</div>` : ''}
          <div class="tiles two">
            <div class="tile"><div class="k">项目</div><div class="v">${esc(r.project)}</div></div>
            <div class="tile"><div class="k">访谈轮次</div><div class="v">${r.rounds}</div></div>
            <div class="tile"><div class="k">关联工单</div><div class="v">${r.tickets.length}</div><div class="s">${r.tickets.map((t) => `<a href="#/tickets/${esc(t)}">${esc(t)}</a>`).join(' ')}${r.delivered?.length ? ` · 已交付 ${r.delivered.length}` : ''}</div></div>
            <div class="tile"><div class="k">创建</div><div class="v" style="font-size:1rem">${fmtTs(r.createdAt)}</div><div class="s">更新 ${fmtTs(r.updatedAt)}${r.scheduledAt ? ` · 排期 ${fmtTs(r.scheduledAt)}` : ''}</div></div>
          </div>
          <section class="sec"><h2>归属与交付闭环</h2>
            <form id="reqAssignForm" class="card stack">
              <div><span class="muted small">提出人：</span><b>${esc(formatPersonName(r.requester, byId) || '—')}</b>${r.requester ? ` <span class="muted small mono">(${esc(r.requester)})</span>` : ''}</div>
              ${r.verificationStatus ? `<div class="small">回访验收：${pill(r.verificationStatus, r.verificationStatus === '已验收' ? 'good' : 'warn')}</div>` : ''}
              <label>状态
                <select name="status">${reqStates.map((s) => `<option value="${esc(s)}"${r.status === s ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select>
              </label>
              <label>处理人${r.assignee && (byId.get(r.assignee)?.name || r.assigneeName) ? ` <span class="muted small">当前：${esc(byId.get(r.assignee)?.name || r.assigneeName)}</span>` : ''}
                <input name="assignee" class="mono" value="${esc(r.assignee || '')}" list="reqPeopleList" autocomplete="off" placeholder="选群成员或输入 ou_…（留空保存即清空）">
              </label>
              <label>交付说明（状态改为「已交付」时自动回推到原飞书话题 @提出人）
                <textarea name="deliveryNote" rows="3" placeholder="写明上线效果、页面位置或操作方法；也可直接在飞书多维表格改状态填说明">${esc(r.deliveryNote || '')}</textarea>
              </label>
              <div class="row"><button class="primary small">保存并同步多维表格</button></div>
            </form>
          </section>
          ${r.splits?.length ? `<section class="sec"><h2>建议拆分（${r.splits.length}）</h2><div class="card"><ol style="margin:0;padding-left:1.2rem">${r.splits.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div></section>` : ''}
          <p class="muted small mono" style="overflow-wrap:anywhere">群 ${esc(r.chatId)}<br>话题 ${esc(r.rootId)}</p>
        </aside>
      </div>`;
    $('#reqAssignForm').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const btn = e.currentTarget.querySelector('button');
      btn.disabled = true;
      try {
        await put(`/api/reqs/${encodeURIComponent(id)}`, {
          status: String(fd.get('status') ?? r.status),
          assignee: String(fd.get('assignee') ?? '').trim(),
          deliveryNote: String(fd.get('deliveryNote') ?? '').trim(),
        });
        toast('已保存并同步多维表格（若标为已交付，daemon 将自动在原话题通知提出人）');
        await req(id);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    };
  }

  // ---------- 文档 ----------
  async function docs(alias, ticket, file) {
    const projects = await api('/api/docs');
    if (!alias && projects.length) alias = projects[0].alias;
    const pr = projects.find((p) => p.alias === alias);
    const ticketFiles = pr && ticket ? (await api(`/api/docs/${encodeURIComponent(alias)}/tickets/${encodeURIComponent(ticket)}`)).files : [];
    const items = pr ? [
      { h: '项目' }, ...pr.files.map((f) => ({ rel: f, label: f })),
      { h: '工单' }, ...pr.tickets.slice().reverse().map((t) => ({ t, label: t })),
    ] : [];
    main.innerHTML = `<div class="head"><h1>文档</h1>
        <div class="row"><select id="proj" style="width:auto">${projects.map((p) => `<option value="${esc(p.alias)}" ${p.alias === alias ? 'selected' : ''}>${esc(p.alias)}（${esc(p.prefix)}-）</option>`).join('')}</select>
        <span class="muted mono small">${esc(pr?.repo || '')}/docs/pipeline</span></div></div>
      <div class="docs with-toc"><ul class="list" id="tree">${items.map((i) => i.h ? `<li class="h">${i.h}</li>` : i.t
        ? `<li data-t="${esc(i.t)}" class="${i.t === ticket ? 'on' : ''}">${esc(i.label)}</li>` + (i.t === ticket ? ticketFiles.map((f) => `<li data-f="${esc(f)}" class="${f === file ? 'on' : ''}" style="padding-left:1.8rem" title="${esc(f)}">${esc(docName(f))}</li>`).join('') : '')
        : `<li data-f="${esc(i.rel)}" class="${!ticket && i.rel === file ? 'on' : ''}">${esc(i.label)}</li>`).join('')}</ul>
      <div id="docBody" class="card doc"><span class="muted">从左边选一个文件：项目级文档，或展开某个工单看它的 PRD、计划、评审……</span></div>
      <nav class="toc" id="toc"></nav></div>`;
    $('#proj').onchange = (e) => (location.hash = `#/docs/${e.target.value}`);
    $('#tree').onclick = (e) => {
      const li = e.target.closest('li');
      if (!li) return;
      if (li.dataset.t) location.hash = `#/docs/${alias}/${li.dataset.t}`;
      else if (li.dataset.f === 'prototype/index.html' && ticket) {
        // 原型是可交互的 html：不在控制台源下渲染，交给 webhook 服务的预览路由
        window.open(`/preview/${encodeURIComponent(ticket)}/`, '_blank', 'noopener');
      } else if (li.dataset.f) location.hash = ticket ? `#/docs/${alias}/${ticket}/${li.dataset.f}` : `#/docs/${alias}/-/${li.dataset.f}`;
    };
    if (file && pr) {
      const rel = ticket ? `${ticket}/${file}` : file;
      const body = $('#docBody');
      body.innerHTML = '<span class="muted">加载中…</span>';
      try {
        const r = await fetch(`/api/docs/${encodeURIComponent(alias)}/file?path=${encodeURIComponent(rel)}`);
        if (!r.ok) throw new Error((await r.json()).error);
        const txt = await r.text();
        body.innerHTML = `<p class="muted mono">${esc(rel)}</p>` + (/\.md$/i.test(rel) ? md(txt) : `<pre>${esc(txt)}</pre>`);
        // 本文目录：长文档（PRD、计划动辄几百行）靠它跳转；hash 已被路由占用，用 scrollIntoView
        const heads = [...body.querySelectorAll('h1, h2, h3')];
        $('#toc').innerHTML = heads.length > 2 ? `<h2>本文目录</h2>${heads.map((h, i) => `<a href="javascript:void 0" data-i="${i}" class="${h.tagName === 'H3' ? 'l3' : ''}">${esc(h.textContent)}</a>`).join('')}` : '';
        $('#toc').onclick = (e) => { const i = e.target.dataset?.i; if (i !== undefined) heads[i].scrollIntoView({ behavior: 'smooth', block: 'start' }); };
      } catch (err) { body.innerHTML = `<span class="err">${esc(err.message)}</span>`; }
    }
  }

  // ---------- 日志 ----------
  async function logs(file = 'daemon') {
    main.innerHTML = `<div class="head"><h1>日志</h1><span class="aside" id="lt"></span></div>
      <div class="row">
        <select id="lf" style="width:auto">${[['daemon', 'daemon（机器人与流水线）'], ['web', 'web（评审 / 预览 / 控制台）'], ['watchdog', '看门狗']].map(([f, l]) => `<option value="${f}" ${f === file ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <input id="lq" placeholder="过滤（正则，不分大小写），回车生效" style="flex:1;min-width:16rem;max-width:40rem">
        <select id="ln" style="width:auto"><option value="200">最近 200 行</option><option value="500">最近 500 行</option><option value="1000">最近 1000 行</option></select>
        <button id="lr">刷新</button><label class="row small" style="gap:.3rem"><input type="checkbox" id="la" style="width:auto">每 10 秒自动刷新</label>
      </div>
      <div class="log" id="lo"></div>`;
    let timer;
    const load = async () => {
      const q = $('#lq').value.trim();
      const r = await api(`/api/logs?file=${$('#lf').value}&lines=${$('#ln').value}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
      $('#lo').textContent = localizeIso(r.lines.join('\n')) || '（空）';
      $('#lt').textContent = `共 ${r.total} 行，显示 ${r.lines.length} 行`;
      $('#lo').scrollTop = $('#lo').scrollHeight;
    };
    $('#lr').onclick = load;
    $('#lf').onchange = load;
    $('#lq').onkeydown = (e) => e.key === 'Enter' && load();
    $('#la').onchange = (e) => { clearInterval(timer); if (e.target.checked) timer = setInterval(load, 10000); };
    window.addEventListener('hashchange', () => clearInterval(timer), { once: true });
    load();
  }

  // ---------- 环境配置 ----------
  async function env() {
    const v = await api('/api/env');
    const restartNote = (k) => k.restart ? `<span class="flag">改后需重启 ${esc(k.restart)}</span>` : '';
    main.innerHTML = `<div class="head"><h1>环境配置</h1></div>
      <p class="lead">凭据只显示是否已配置；填了才会改，留空即不动。非凭据键改后 daemon 10 秒内热生效，标了「需重启」的要去「重启」页。</p>
      <form id="envForm" class="stack">
        <div class="cards masonry">${v.groups.map((g) => `<section class="card"><h2>${esc(g.name)}</h2><div class="form">${g.keys.map((k) => k.key === 'PIPELINE_PROJECTS'
          // 项目表只在「项目配置」页改：两个入口同时能改同一行，迟早互相覆盖
          ? `<label>${esc(k.key)}</label><input class="mono" value="${esc(k.value)}" readonly tabindex="-1" style="opacity:.7">
             <div class="desc">只读。去 <a href="#/projects">项目配置</a> 改</div>`
          : `
          <label for="k_${esc(k.key)}">${esc(k.key)}${k.secret ? '<span class="flag secret">凭据</span>' : ''}${restartNote(k)}</label>
          <input id="k_${esc(k.key)}" name="${esc(k.key)}" class="mono" ${k.secret ? `type="password" placeholder="${k.set ? `已配置（${k.length} 位），留空不改` : '未配置'}" autocomplete="new-password"` : `value="${esc(k.value)}" data-orig="${esc(k.value)}"`}>
          <div class="desc">${esc(k.desc)}</div>`).join('')}</div></section>`).join('')}</div>
        <div class="savebar"><button class="primary" id="envSave">保存并热重载</button><span class="muted small" id="envMsg">没有改动</span></div>
      </form>`;
    $('#envForm').oninput = () => {
      const n = [...$('#envForm').querySelectorAll('input[name]')].filter((i) => (i.type === 'password' ? i.value : i.value !== i.dataset.orig)).length;
      $('#envMsg').textContent = n ? `已改 ${n} 项，未保存` : '没有改动';
    };
    $('#envForm').onsubmit = async (e) => {
      e.preventDefault();
      const changes = {};
      for (const inp of e.target.querySelectorAll('input[name]')) {
        if (inp.type === 'password') { if (inp.value) changes[inp.name] = inp.value; }
        else if (inp.value !== inp.dataset.orig) changes[inp.name] = inp.value;
      }
      if (!Object.keys(changes).length) return toast('没有改动');
      try {
        const r = await put('/api/env', { mtime: v.mtime, changes });
        toast(`已保存 ${Object.keys(changes).length} 项${r.needsRestart.length ? `；需重启：${r.needsRestart.join('、')}` : '，daemon 10 秒内生效'}`);
        env();
      } catch (err) { toast(err.message, true); }
    };
  }

  // ---------- 项目配置 ----------
  const PFIELDS = [['alias', '别名', '字母开头，字母数字-'], ['prefix', '工单号前缀', '1-6 个字母'], ['repo', '本地仓库路径', '正斜杠'], ['gitlab', 'GitLab 路径', 'group/name'], ['jenkins', 'Jenkins 任务', 'folder/job'],
    ['wikiArchive', 'Wiki 归档节点', ''], ['wikiKnowledge', 'Wiki 系统地图节点', ''], ['chatId', '绑定群 chat_id', 'oc_…'], ['owner', '负责人', 'ou_…（排期卡只认他）']];
  async function projects() {
    const [v, people] = await Promise.all([api('/api/projects'), api('/api/people').catch(() => ({ people: [], note: '候选人读取失败' }))]);
    const list = v.projects.map((p) => ({ ...p }));
    const personLabel = (p) => `${p.name || '（未知姓名）'}${p.messages ? ` · 最近 @机器人 ${p.messages} 次${p.lastAt ? `，${fmtAgo(Date.now() - Date.parse(p.lastAt))}` : ''}` : ''}`;
    const byId = new Map(people.people.map((p) => [p.openId, p]));
    const field = (p, i, [k, label, hint]) => {
      const input = `<input class="mono" data-i="${i}" data-k="${k}" value="${esc(p[k] || '')}" placeholder="${esc(hint)}"${k === 'owner' ? ' list="peopleList" autocomplete="off"' : ''}>`;
      if (k !== 'owner') return `<label>${esc(label)}</label>${input}`;
      const who = p.owner && byId.get(p.owner);
      return `<label>${esc(label)}</label>${input}<div class="desc">${who ? esc(personLabel(who)) : p.owner ? '不在候选人里（手填的 open_id）' : '未设：排期卡谁都可以点。点输入框从候选人里选。'}</div>`;
    };
    const render = () => {
      main.innerHTML = `<div class="head"><h1>项目配置</h1><span class="aside">${list.length} 个项目</span></div>
        <p class="lead">保存 = 备份 .env、改写 PIPELINE_PROJECTS 一行、daemon 10 秒内原地替换项目表（与群里 /bind、/addproject 同一条路）。</p>
        ${people.note ? `<div class="notice small">${esc(people.note)}。开通方法：飞书开放平台 → 本应用 → 权限管理 → 搜 im:chat.members:read → 开通并发布版本。</div>` : ''}
        <datalist id="peopleList">${people.people.map((p) => `<option value="${esc(p.openId)}">${esc(personLabel(p))}</option>`).join('')}</datalist>
        <form id="pf" class="stack">
          <div class="cards">${list.map((p, i) => `<section class="card">
            <div class="row between" style="margin-bottom:.9rem"><h3 class="cardtitle" style="margin:0">${esc(p.alias || '新项目')}${p.prefix ? ` <span class="muted small">${esc(p.prefix)}-</span>` : ''}</h3>
              <button type="button" class="danger small" data-del="${i}">移除</button></div>
            <div class="form">${PFIELDS.map((f) => field(p, i, f)).join('')}</div></section>`).join('')}</div>
          <div class="savebar"><button class="primary">保存并热重载</button><button type="button" id="padd">添加项目</button></div>
        </form>`;
      $('#pf').oninput = (e) => { const { i, k } = e.target.dataset; if (i !== undefined) list[i][k] = e.target.value; };
      $('#pf').onclick = (e) => { const d = e.target.dataset.del; if (d !== undefined && confirm(`移除项目 ${list[d].alias || '(未命名)'}？`)) { list.splice(d, 1); render(); } };
      $('#padd').onclick = () => { list.push({ alias: '', prefix: '', repo: '' }); render(); };
      $('#pf').onsubmit = async (e) => {
        e.preventDefault();
        try { await put('/api/projects', { mtime: v.mtime, projects: list }); toast('项目表已保存，daemon 10 秒内生效'); projects(); }
        catch (err) { toast(err.message, true); }
      };
    };
    render();
  }

  // ---------- 阶段参数 ----------
  async function stages() {
    const s = await api('/api/stages');
    main.innerHTML = `<div class="head"><h1>阶段参数</h1><span class="aside">只读</span></div>
      <p class="lead">这些数字在 src/config.ts 里，每个都附着实测校准依据，改动走代码评审。推理档位统一钉在 <b>${esc(s.effort)}</b>；同一来源打回 implement 上限 ${s.fixRoundCap} 轮；implement 自动续跑上限 ${s.autoContinueCap} 批。</p>
      <div class="wrap"><table><thead><tr><th>阶段</th><th>模型</th><th class="num">轮数上限</th><th class="num">预算</th><th>工具</th></tr></thead><tbody>
      ${s.stages.map((x) => `<tr><td>${esc(x.stage)}</td><td>${esc(x.model)}</td><td class="num">${x.maxTurns}</td><td class="num">${money(x.budgetUsd)}</td><td class="mono">${esc(x.tools)}</td></tr>`).join('')}
      </tbody></table></div>`;
  }

  // ---------- 重启 ----------
  async function restart() {
    const o = await api('/api/overview');
    const rt = o.runtime;
    const throttled = o.lastRestart && o.lastRestart.minutesAgo < 10;
    main.innerHTML = `<div class="head"><h1>重启</h1></div>
      <div class="split even">
      <section class="sec"><h2>daemon（飞书机器人与流水线）</h2>
      <div class="card">
        <p>重启 = 写入 <code>data/daemon.stop</code>。daemon 每 10 秒看一眼：<b>没有阶段会话在执行</b>时自行退出（有卡片等人最多再等 5 分钟），看门狗 2 分钟内以最新代码拉起。</p>
        <ul>
          <li>当前在跑会话：<b>${rt ? rt.concurrency.inUse : '?'}</b>${rt?.active.length ? `（${esc(rt.active.join('、'))}）` : ''}${rt?.concurrency.inUse ? ' — 会等它们结束再退' : ''}</li>
          <li>待答卡片：<b>${rt ? Object.values(rt.pending).reduce((s, l) => s + l.length, 0) : '?'}</b>${rt && Object.keys(rt.pending).length ? ' — 重启后这些卡失效，daemon 启动时会在群里提示' : ''}</li>
          <li>上次看门狗 RESTART：${o.lastRestart ? `${esc(o.lastRestart.at.replace('T', ' '))}（${o.lastRestart.minutesAgo} 分钟前）` : '无记录'}${throttled ? ' — <b>不足 10 分钟，看门狗会跳过拉起</b>，请稍等' : ''}</li>
          <li>空窗约 2 分钟：这期间群里的消息会丢；看门狗只在有人登录本机时运行。</li>
        </ul>
        ${o.stopPending ? '<div class="notice">停止信号已在，等 daemon 退出。</div>' : ''}
        <div class="actions"><button class="danger" id="doRestart" ${o.stopPending ? 'disabled' : ''}>重启 daemon</button></div>
        <h3 class="small muted" style="margin:1rem 0 .3rem">进度</h3><div class="log short" id="rlog">（点了之后这里每 5 秒刷新：心跳消失 → 看门狗 RESTART → 心跳恢复）</div>
      </div>
      </section>
      <section class="sec"><h2>web 服务（本控制台 + GitLab 评审 + 结果预览）</h2>
      <div class="card">
        <p>改了标着「需重启 web」的配置（如 GitLab 触发词、端口、控制台口令）后用这个。web 服务 5 秒内退出（有 MR 评审在跑会等它跑完），看门狗 2 分钟内拉起。</p>
        <p class="muted">这个页面本身会断开，重新拉起后要重新输一次口令。</p>
        <div class="actions"><button class="danger" id="doRestartWeb">重启 web 服务</button></div>
      </div>
      </section>
      </div>`;
    let timer;
    const watch = async () => {
      const x = await api('/api/overview');
      const line = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })}  daemon ${x.daemon.alive ? '在线' : '不在线'}${x.runtime ? `（心跳 ${x.runtime.ageSec}s 前，pid ${x.runtime.pid}）` : ''}${x.stopPending ? '，停止信号待处理' : ''}${x.lastRestart ? `，上次 RESTART ${x.lastRestart.minutesAgo} 分钟前` : ''}`;
      $('#rlog').textContent += `\n${line}`;
    };
    $('#doRestart').onclick = async (e) => {
      if (!confirm('确定重启 daemon？空闲时才会退出，空窗约 2 分钟。')) return;
      e.target.disabled = true;
      try { await post('/api/restart'); toast('已发出重启'); $('#rlog').textContent = '已写入停止信号'; timer = setInterval(watch, 5000); } catch (err) { toast(err.message, true); }
    };
    $('#doRestartWeb').onclick = async (e) => {
      if (!confirm('确定重启 web 服务？本页面会断开约 2 分钟。')) return;
      e.target.disabled = true;
      try { await post('/api/restart-web'); toast('web 服务即将重启，约 2 分钟后刷新本页'); } catch (err) { toast(err.message, true); }
    };
    window.addEventListener('hashchange', () => clearInterval(timer), { once: true });
  }

  // ---------- 命名执行配置 ----------
  async function agents() {
    const view = await api('/api/agents');
    const c = view.configuration;
    const labels = { clarify: '澄清', plan: '计划', implement: '实现', review: '评审', acceptance: '验收', compound: '沉淀', triage: '分诊', fast: '快车道', classify: '意图识别', run: '/run 与续聊', draft: '需求草拟', prototype: '原型', 'mr-review': 'MR 评审' };
    const eligible = c.profiles.filter(p => p.state !== 'draft');
    const options = (selected, entry) => '<option value="">继承</option>' + eligible.map(p => `<option value="${esc(p.id)}" ${selected === p.id ? 'selected' : ''} ${p.state === 'active' && (entry ? !p.validation?.entries.includes(entry) : view.entries.some(e => !p.validation?.entries.includes(e))) ? 'disabled title="此配置仅验证部分用途，请按入口选择"' : ''}>${esc(p.name)}</option>`).join('');
    const selectionHtml = (selection, scope) => `<div class="card"><label>默认配置 <select data-scope="${esc(scope)}" data-entry="default">${options(selection.default)}</select></label><div class="wrap"><table><tbody>${view.entries.map(entry => `<tr><td>${esc(labels[entry])}</td><td><select data-scope="${esc(scope)}" data-entry="${entry}">${options(selection.entries?.[entry], entry)}</select></td></tr>`).join('')}</tbody></table></div></div>`;
    main.innerHTML = `<div class="head"><h1>执行配置</h1><span class="aside">修改只影响新任务；已有工单需显式切换</span></div>
      <section class="sec"><h2>配置库</h2><div class="wrap"><table><thead><tr><th>名称</th><th>CLI / 模型</th><th>状态与能力</th><th>操作</th></tr></thead><tbody>${c.profiles.map(p => {
        const missing = Object.entries(view.capabilities[p.cli]).filter(([, cap]) => !cap.supported);
        const strict = p.constraintMode === 'strict';
        return `<tr><td>${esc(p.name)}<div class="muted small">${esc(p.id)}</div></td><td>${esc(p.cli)}<div>${p.modelSource === 'cli' ? '模型与推理强度跟随 CLI' : `${esc(p.provider || 'CLI 原生配置')} / ${esc(p.model || '按入口默认')}`}</div><div class="small muted">${strict ? '严格兼容' : '原生约束'}</div></td><td>${pill(p.state === 'draft' ? '待验证' : p.state === 'legacy' ? '原有配置' : '已验证', missing.length && strict ? 'bad' : p.state === 'draft' ? 'warn' : 'good')}${missing.map(([, cap]) => `<div class="small ${strict ? 'err' : 'muted'}">${esc(cap.reason)}</div>`).join('')}${p.validation ? `<div class="small muted">${esc(p.validation.account)} · ${esc(p.validation.cliVersion)} · ${fmtTs(p.validation.at)}</div>` : ''}</td><td><button data-edit="${esc(p.id)}">编辑</button> <button data-probe="${esc(p.id)}">验证</button>${p.state !== 'legacy' ? ` <button data-delete="${esc(p.id)}">删除</button>` : ''}</td></tr>`;
      }).join('')}</tbody></table></div></section>
      <section class="sec"><h2 id="profileTitle">新增配置</h2><form class="card" id="agentForm"><div class="row">
        <label>ID<input name="id" required pattern="[a-z][a-z0-9-]{0,63}" placeholder="opencode-development"></label>
        <label>名称<input name="name" required placeholder="OpenCode 日常开发"></label>
        <label>CLI<select name="cli"><option>codex</option><option>claude</option><option>opencode</option></select></label>
        <label>约束模式<select name="constraintMode"><option value="native">CLI 原生约束</option><option value="strict">严格兼容</option></select></label>
        <label>模型与推理强度<select name="modelSource"><option value="cli">跟随 CLI 原生配置</option><option value="pipeline">由流水线指定（兼容原配置）</option></select></label>
        <label>提供商<input name="provider" placeholder="OpenCode provider；其余填 cli"></label>
        <label>模型<input name="model" placeholder="流水线指定模式：空白沿用入口预设"></label>
        <label>凭据环境变量引用<input name="credentialRef" placeholder="仅 Claude 支持；只填变量名"></label>
      </div><div class="row"><label>最大轮数<input type="number" min="1" step="1" name="maxTurns" placeholder="按入口默认"></label>
        <label>预算 USD<input type="number" min="0.001" step="0.001" name="budgetUsd" placeholder="按入口默认"></label>
        <label>超时（秒）<input type="number" min="1" name="timeoutSeconds" placeholder="10800"></label>
        <label>推理档位<select name="effort"><option value="">默认</option><option>low</option><option>medium</option><option>high</option><option>max</option></select></label></div>
      <label>Codex Windows 沙箱<select name="windowsSandbox"><option value="">CLI 原生配置</option><option value="mxc">MXC（兼容设备推荐）</option><option value="elevated">elevated</option><option value="unelevated">unelevated（网络隔离较弱）</option></select></label>
      <p class="muted small">跟随 CLI 时不传模型与推理强度覆盖参数，新任务和续聊均遵循 CLI 原生选择规则。编排器调用失败直接报错，不自动切换备用 CLI 或模型；CLI 内部默认选择及原生回退仍由 CLI 配置决定。选择规则保存后无需重启，对新任务生效；已有工单需显式切换。保存配置为草稿，通过验证后可选择。原生模式允许权限与步骤语义差异；Codex/OpenCode 不执行金额上限，Codex 不执行轮数上限。仍执行超时，保留真实子代理及交接验证。</p><button type="submit">保存草稿</button> <button type="reset">清空</button></form></section>
      <section class="sec"><h2>能力验证</h2><div class="card"><p>选择用途后，点击配置的“验证”。验证使用隔离目录，调用数量按 CLI 原生能力计算；子代理或浏览器增加一次。执行前展示实际数量、原生限制和不支持的限制。费用没有绝对硬上限。</p>
      <div class="row">${view.entries.map(entry => `<label><input type="checkbox" data-probe-entry="${entry}"> ${esc(labels[entry])}</label>`).join('')}</div><label><input type="checkbox" id="probeBrowser" checked> 同时验证 Playwright 浏览器能力（未验证时不能用于 e2e: playwright）</label><pre id="probeReport" hidden></pre></div></section>
      <section class="sec"><h2>全局默认</h2>${selectionHtml(c.global, 'global')}</section>
      <section class="sec"><h2>项目覆盖</h2><p class="muted">同层级控制台选择优先于 PIPELINE.md；空白表示继承。可在文件使用 execution / execution.review 等键。</p>${view.projects.map(p => `<h3>${esc(p.alias)}</h3>${selectionHtml(c.projects[p.repo] || {}, p.repo)}`).join('')}
      <button id="saveSelections">保存选择规则</button></section>`;
    const form = $('#agentForm');
    const syncModelSource = () => {
      if (form.elements.constraintMode.value === 'strict') form.elements.modelSource.value = 'pipeline';
      const follows = form.elements.modelSource.value === 'cli';
      for (const key of ['provider', 'model', 'credentialRef', 'effort']) form.elements[key].disabled = follows;
    };
    form.elements.modelSource.onchange = syncModelSource;
    form.elements.constraintMode.onchange = syncModelSource;
    form.addEventListener('reset', () => setTimeout(syncModelSource, 0));
    syncModelSource();
    form.onsubmit = async e => {
      e.preventDefault();
      const values = Object.fromEntries(new FormData(form));
      const profile = { id: values.id.trim(), name: values.name.trim(), cli: values.cli, constraintMode: values.constraintMode, state: 'draft', parameters: {} };
      if (values.modelSource === 'cli') profile.modelSource = 'cli';
      for (const key of ['provider', 'model', 'credentialRef']) if (values[key]?.trim()) profile[key] = values[key].trim();
      for (const key of ['maxTurns', 'budgetUsd']) if (values[key]) profile.parameters[key] = Number(values[key]);
      if (values.timeoutSeconds) profile.parameters.timeoutMs = Number(values.timeoutSeconds) * 1000;
      if (values.effort) profile.parameters.effort = values.effort;
      if (values.windowsSandbox) profile.parameters.windowsSandbox = values.windowsSandbox;
      const next = structuredClone(c);
      const index = next.profiles.findIndex(p => p.id === profile.id);
      if (index >= 0 && next.profiles[index].state === 'legacy') { toast('原有配置不能覆盖，请使用新 ID', true); return; }
      if (index >= 0) next.profiles[index] = profile; else next.profiles.push(profile);
      try { await put('/api/agents', { revision: c.revision, configuration: next }); toast('草稿已保存'); await agents(); } catch (err) { toast(err.message, true); }
    };
    main.querySelectorAll('[data-edit]').forEach(button => button.onclick = () => {
      const p = c.profiles.find(profile => profile.id === button.dataset.edit);
      form.reset();
      for (const key of ['id', 'name', 'cli', 'provider', 'model', 'credentialRef']) form.elements[key].value = p[key] || '';
      form.elements.constraintMode.value = p.constraintMode || 'native';
      form.elements.modelSource.value = p.modelSource === 'cli' ? 'cli' : 'pipeline';
      if (p.state === 'legacy') { form.elements.id.value = `${p.cli}-custom`; form.elements.name.value = `${p.cli} 自定义`; }
      for (const key of ['maxTurns', 'budgetUsd', 'effort', 'windowsSandbox']) form.elements[key].value = p.parameters[key] || '';
      form.elements.timeoutSeconds.value = p.parameters.timeoutMs ? p.parameters.timeoutMs / 1000 : '';
      syncModelSource();
      form.scrollIntoView({ behavior: 'smooth' });
    });
    main.querySelectorAll('[data-delete]').forEach(button => button.onclick = async () => {
      if (!confirm('删除此配置？已有工单快照仍保留。正在引用它的选择规则需先修改。')) return;
      const next = structuredClone(c); next.profiles = next.profiles.filter(p => p.id !== button.dataset.delete);
      try { await put('/api/agents', { revision: c.revision, configuration: next }); await agents(); } catch (err) { toast(err.message, true); }
    });
    main.querySelectorAll('[data-probe]').forEach(button => button.onclick = async () => {
      const entries = [...main.querySelectorAll('[data-probe-entry]:checked')].map(input => input.dataset.probeEntry);
      const browser = $('#probeBrowser').checked;
      if (!entries.length) { toast('请先选择验证用途', true); return; }
      let plan;
      try { plan = await post('/api/agents/' + encodeURIComponent(button.dataset.probe) + '/validation-plan', { revision: c.revision, entries, browser }); } catch (err) { toast(err.message, true); return; }
      if (!confirm('本次计划：' + plan.calls + ' 次模型调用。' + plan.budgetSemantics + '\n' + plan.contexts.map(g => g.entry + ' / ' + (g.model === '@cli-default' ? 'CLI 原生选择' : g.model) + ': ' + g.calls + ' 次，' + (g.budgetPerCallUsd === null ? '无金额上限' : '原生预算参数 $' + g.budgetPerCallUsd)).join('\n') + '\n' + plan.errors.join('\n') + '\n现在开始？')) return;
      button.disabled = true;
      const report = $('#probeReport'); report.hidden = false; report.textContent = '正在验证，请保持页面打开…';
      try { const result = await post(`/api/agents/${encodeURIComponent(button.dataset.probe)}/validate`, { revision: c.revision, entries, browser, confirmCost: true, planToken: plan.token }); report.textContent = [...result.checks, ...result.errors, result.costStatus === 'unknown' ? '美元费用未知；没有原生金额上限。' : `已报告费用：$${result.costUsd.toFixed(4)}${result.costStatus === 'partial' ? '（另有未报告费用，总额未知）' : ''}`, result.ok ? '验证通过，请刷新后设置选择规则。' : '未启用：请处理上述问题。'].join('\n'); }
      catch (err) { report.textContent = err.message; }
      finally { button.disabled = false; }
    });
    $('#saveSelections').onclick = async () => {
      const next = structuredClone(c); next.global = {}; next.projects = {};
      main.querySelectorAll('[data-scope]').forEach(select => {
        if (!select.value) return;
        const selection = select.dataset.scope === 'global' ? next.global : next.projects[select.dataset.scope] ||= {};
        if (select.dataset.entry === 'default') selection.default = select.value;
        else (selection.entries ||= {})[select.dataset.entry] = select.value;
      });
      try { await put('/api/agents', { revision: c.revision, configuration: next }); toast('选择规则已保存，新任务生效'); await agents(); } catch (err) { toast(err.message, true); }
    };
  }

  // ---------- 回复展示 ----------
  const outputStages = { answer: '普通问答', intake: '需求收集', confirmation: '确认卡', delivery: '交付总结' };
  const outputLevels = { concise: '简洁', professional: '专业' };
  const outputOptions = (value, inherit = false) => `${inherit ? '<option value="">继承</option>' : ''}${Object.entries(outputLevels).map(([key, label]) => `<option value="${key}" ${key === value ? 'selected' : ''}>${label}</option>`).join('')}`;
  function outputMarkdown(value) {
    const template = document.createElement('template');
    template.innerHTML = mdRaw(value);
    template.content.querySelectorAll('[href], [src]').forEach(el => {
      for (const attr of ['href', 'src']) if (el.hasAttribute(attr)) {
        try {
          const protocol = new URL(el.getAttribute(attr), location.href).protocol;
          if (!(attr === 'href' ? ['http:', 'https:', 'mailto:'] : ['http:', 'https:']).includes(protocol)) el.removeAttribute(attr);
        } catch { el.removeAttribute(attr); }
      }
    });
    return template.innerHTML;
  }

  async function outputSettings() {
    const [saved, projectView] = await Promise.all([api('/api/output-settings'), api('/api/projects')]);
    const draft = structuredClone(saved);
    const projects = projectView.projects || [];
    let selected = projects[0]?.outputRepo || '';
    const draw = () => {
      const project = draft.projects[selected] || {};
      const dirty = JSON.stringify(saved) !== JSON.stringify(draft);
      main.innerHTML = `<div class="head"><h1>回复展示</h1><a href="#/outputs">查看回复记录 →</a></div>
        <p class="muted">保存后新回复立即使用新设置；正在执行的本轮保持原设置。</p>
        <section class="sec"><h2>全局默认</h2><div class="card"><label>展示档位 <select id="outputGlobal">${outputOptions(draft.defaultLevel)}</select></label></div></section>
        <section class="sec"><h2>项目覆盖</h2><div class="card">${projects.length ? `<label>项目 <select id="outputProject">${projects.map(p => `<option value="${esc(p.outputRepo)}" ${p.outputRepo === selected ? 'selected' : ''}>${esc(p.alias)}（${esc(p.repo)}）</option>`).join('')}</select></label>
          <p><label>项目默认 <select id="outputDefault">${outputOptions(project.defaultLevel, true)}</select></label></p>
          <div class="wrap"><table><thead><tr><th>阶段</th><th>覆盖</th><th>最终生效值与来源</th></tr></thead><tbody>${Object.entries(outputStages).map(([stage, label]) => {
            const own = project.stages?.[stage];
            const effective = own || project.defaultLevel || draft.defaultLevel;
            const source = own ? '阶段覆盖' : project.defaultLevel ? '项目默认' : '全局默认';
            return `<tr><td>${label}</td><td><select data-output-stage="${stage}">${outputOptions(own, true)}</select></td><td>${outputLevels[effective]} · ${source}</td></tr>`;
          }).join('')}</tbody></table></div><button id="outputInherit">恢复项目继承</button>` : '<p class="muted">尚无项目，请先在项目配置中添加。</p>'}</div></section>
        <section class="sec"><h2>固定示例预览</h2><p class="muted">示例展示两档的内容结构，不调用模型。</p><div class="row"><div class="card output-preview"><h3>简洁</h3><p><b>订单导出已完成</b></p><p>已支持按日期导出订单，验收通过。</p><p>风险：历史订单尚未回填。</p><p>待办：安排历史数据回填。</p></div><div class="card output-preview"><h3>专业</h3><p><b>订单导出已完成</b></p><p>已支持按日期筛选并导出订单，验收通过。</p><p>验证：日期筛选与导出文件已通过验收。</p><p>风险：历史订单尚未回填。</p><p>待办：安排历史数据回填。</p></div></div></section>
        <div class="row"><button id="saveOutput" ${dirty ? '' : 'disabled'}>保存设置</button><span class="${dirty ? 'err' : 'muted'}">${dirty ? '有未保存的修改' : '已保存'}</span></div>`;
      $('#outputGlobal').onchange = e => { draft.defaultLevel = e.target.value; draw(); };
      if (projects.length) {
        $('#outputProject').onchange = e => { selected = e.target.value; draw(); };
        const change = (key, value) => {
          const item = draft.projects[selected] ||= {};
          if (key === 'defaultLevel') { if (value) item.defaultLevel = value; else delete item.defaultLevel; }
          else { if (value) (item.stages ||= {})[key] = value; else if (item.stages) delete item.stages[key]; if (item.stages && !Object.keys(item.stages).length) delete item.stages; }
          if (!Object.keys(item).length) delete draft.projects[selected];
          draw();
        };
        $('#outputDefault').onchange = e => change('defaultLevel', e.target.value);
        main.querySelectorAll('[data-output-stage]').forEach(el => el.onchange = e => change(el.dataset.outputStage, e.target.value));
        $('#outputInherit').onclick = () => { delete draft.projects[selected]; draw(); };
      }
      $('#saveOutput').onclick = async () => {
        try { await put('/api/output-settings', { revision: saved.revision, configuration: draft }); toast('设置已保存，新回复立即生效'); await outputSettings(); }
        catch (err) { toast(err.message, true); }
      };
    };
    draw();
  }

  async function outputs() {
    const records = await api('/api/outputs');
    main.innerHTML = `<div class="head"><h1>回复记录</h1><a href="#/output-settings">回复展示设置</a></div>${records.length ? `<div class="wrap"><table><thead><tr><th>标题</th><th>项目 / 阶段</th><th>生成时间</th><th>档位</th></tr></thead><tbody>${records.map(r => `<tr><td><a href="#/outputs/${encodeURIComponent(r.id)}">${esc(r.title)}</a></td><td>${esc(r.project || r.repo || '—')} / ${esc(outputStages[r.stage] || r.stage)}</td><td>${esc(fmtTs(r.createdAt))}</td><td>${esc(outputLevels[r.level] || r.level)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="card muted">暂无回复记录。</div>'}`;
  }

  async function outputDetail(id) {
    const record = await api('/api/outputs/' + encodeURIComponent(id));
    let level = record.level || 'concise';
    const list = (title, values) => `<h3>${title}</h3>${values?.length ? `<ul>${values.map(v => `<li>${esc(v)}</li>`).join('')}</ul>` : '<p class="muted">无</p>'}`;
    const draw = () => {
      const body = record.summary ? outputMarkdown(record.summary) : '<p class="muted">此记录没有保存摘要，以下为原文。</p>';
      const detail = (!record.summary || level === 'professional') && record.detail ? outputMarkdown(record.detail) : '';
      main.innerHTML = `<div class="head"><h1>${esc(record.title)}</h1><a href="#/outputs">← 回复记录</a></div><p class="muted">${esc(fmtTs(record.createdAt))} · ${esc(record.project || record.repo || '—')} · ${esc(outputStages[record.stage] || record.stage)} · 业务版本：${esc(record.materialRevision ?? '未记录')}</p><div class="row"><button id="outputConcise" ${level === 'concise' ? 'disabled' : ''}>摘要</button><button id="outputProfessional" ${level === 'professional' ? 'disabled' : ''}>详情</button></div><section class="sec card"><div class="output-body">${body}${detail}</div>${list('风险', record.risks)}${list('待办', record.actions)}${level === 'professional' ? list('依据', record.evidence) : ''}</section>`;
      $('#outputConcise').onclick = () => { level = 'concise'; draw(); };
      $('#outputProfessional').onclick = () => { level = 'professional'; draw(); };
    };
    draw();
  }

  // ---------- 问题 ----------
  const bugStates = ['待分诊', '待复现', '待修复', '修复中', '待上线', '待验证', '已关闭', '重复', '已转需求', '使用问题'];
  const bugMeaning = { S1: '核心不可用或严重数据问题', S2: '主要功能受阻', S3: '功能受影响但可绕过', S4: '轻微影响', P0: '立即安排', P1: '尽快安排', P2: '正常排期', P3: '低优先级排期' };
  async function bugs() {
    const [items, projects] = await Promise.all([api('/api/bugs'), api('/api/projects')]);
    main.innerHTML = `<div class="head"><h1>问题</h1><span class="aside">共 ${items.length} 条</span></div>
      <details class="card"><summary>登记问题</summary><form id="bugNew" class="stack">
        <label>项目<select name="project" required><option value="">请选择项目</option>${projects.projects.map(p => `<option value="${esc(p.alias)}">${esc(p.alias)}</option>`).join('')}</select></label>
        <label>标题<input name="title" required></label><label>原始反馈<textarea name="raw" required></textarea></label><label>附件或证据引用（每行一条）<textarea name="evidenceRefs"></textarea></label>
        <label>提出人<input name="requester" required></label><button class="primary">登记</button></form></details>
      <div class="row"><label>项目 <select id="bugProject"><option value="">全部</option>${projects.projects.map(p => `<option>${esc(p.alias)}</option>`).join('')}</select></label>
        <label>状态 <select id="bugState"><option value="">全部</option>${bugStates.map(s => `<option>${s}</option>`).join('')}</select></label>
        <label>负责人 <select id="bugOwner"><option value="">全部</option><option value="__none">未分配</option>${[...new Set(items.map(b => b.owner).filter(Boolean))].map(o => `<option>${esc(o)}</option>`).join('')}</select></label></div>
      <div id="bugRows"></div>`;
    const draw = () => {
      const list = items.filter(b => (!$('#bugProject').value || b.project === $('#bugProject').value) && (!$('#bugState').value || b.status === $('#bugState').value) && (!$('#bugOwner').value || ($('#bugOwner').value === '__none' ? !b.owner : b.owner === $('#bugOwner').value)));
      $('#bugRows').innerHTML = `<div class="wrap"><table><thead><tr><th>编号</th><th>标题</th><th>项目</th><th>严重程度</th><th>优先级</th><th>状态</th><th>负责人</th><th>更新时间</th></tr></thead><tbody>${list.map(b => `<tr><td><a href="#/bugs/${encodeURIComponent(b.id)}">${esc(b.id)}</a></td><td>${esc(b.title)}</td><td>${esc(b.project)}</td><td>${esc(b.severity)}<div class="small muted">${esc(bugMeaning[b.severity])}</div></td><td>${esc(b.priority)}<div class="small muted">${esc(bugMeaning[b.priority])}</div></td><td>${pill(b.status, b.status === '待验证' ? 'warn' : '')} ${b.waitingForInfo ? pill('等待补充', 'warn') : ''}</td><td>${b.owner ? esc(b.owner) : pill('未分配', 'warn')}</td><td>${esc(fmtTs(b.updatedAt))}</td></tr>`).join('')}</tbody></table></div>`;
    };
    ['bugProject', 'bugState', 'bugOwner'].forEach(id => $('#' + id).onchange = draw); draw();
    let createRequestId; $('#bugNew').oninput = () => { createRequestId = undefined; };
    $('#bugNew').onsubmit = async e => { e.preventDefault(); const f = new FormData(e.currentTarget); const requestId = createRequestId ||= crypto.randomUUID();
      const button = e.currentTarget.querySelector('button'); button.disabled = true;
      try { const b = await post('/api/bugs', { project: f.get('project'), title: f.get('title'), raw: f.get('raw'), requester: f.get('requester'), evidenceRefs: String(f.get('evidenceRefs') || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean), requestId }); location.hash = '#/bugs/' + encodeURIComponent(b.id); }
      catch (err) { toast(err.message, true); } finally { button.disabled = false; } };
  }

  async function bug(id) {
    const b = await api('/api/bugs/' + encodeURIComponent(id));
    const queuedId = sessionStorage.getItem('bug-request:' + id);
    const queued = queuedId ? await api('/api/bug-requests/' + encodeURIComponent(queuedId)).catch(() => null) : null;
    const fields = {
      triage: ['severity', 'priority', 'owner', 'summary', 'reason'], update: ['severity', 'priority', 'owner', 'summary', 'reason'],
      'need-info': ['reason'], supplement: ['raw', 'evidenceRefs', 'reason'], reproduce: ['result', 'evidenceRefs', 'reason'],
      'fix-ready': ['fixVersion', 'evidenceRefs'], deploy: ['deployedVersion', 'evidenceRefs'], 'verify-pass': ['evidenceRefs'],
      'verify-fail': ['evidenceRefs', 'reason'], reopen: ['reason'], duplicate: ['duplicateOf', 'reason'],
      reclassify: ['classification', 'relatedRequirement', 'reason'], 'start-fix': [], investigate: [],
    };
    const labels = { create: '登记', refine: '整理摘要', 'bind-thread': '绑定话题', 'reserve-ticket': '预留修复工单', 'link-ticket': '关联修复工单', 'ticket-start-failed': '修复工单启动失败', 'fix-ready': '修复完成', triage: '分诊', update: '手工更新摘要和分诊信息', 'need-info': '请求补充', supplement: '补充反馈', reproduce: '记录复现或定位', deploy: '登记上线', 'verify-pass': '验证通过并关闭', 'verify-fail': '验证失败', reopen: '重新打开', duplicate: '关联重复问题', reclassify: '改为使用问题或需求', 'start-fix': '请求修复', investigate: '提炼与调查' };
    const fieldLabels = { severity: '严重程度', priority: '优先级', owner: '负责人', summary: '业务摘要', reason: '原因或说明', raw: '补充内容', evidenceRefs: '证据引用（每行一条）', result: '复现结果', fixVersion: '修复版本', deployedVersion: '上线版本', round: '验证轮次', duplicateOf: '重复的问题编号', classification: '归类', relatedRequirement: '关联需求编号（转需求必填）' };
    const choices = { severity: ['S1', 'S2', 'S3', 'S4'], priority: ['P0', 'P1', 'P2', 'P3'], result: ['reproduced', 'located', 'not-reproduced'], classification: ['usage', 'requirement'] };
    const choiceLabels = { S1: 'S1 · 核心不可用或严重数据问题', S2: 'S2 · 主要功能受阻', S3: 'S3 · 功能受影响但可绕过', S4: 'S4 · 轻微影响', P0: 'P0 · 立即安排', P1: 'P1 · 尽快安排', P2: 'P2 · 正常排期', P3: 'P3 · 低优先级排期', reproduced: '已复现', located: '已定位', 'not-reproduced': '未复现', usage: '使用问题', requirement: '需求' };
    const requiredFields = { 'need-info': ['reason'], supplement: ['raw'], reproduce: ['result', 'evidenceRefs'], 'fix-ready': ['fixVersion', 'evidenceRefs'], deploy: ['deployedVersion', 'evidenceRefs'], 'verify-pass': ['evidenceRefs'], 'verify-fail': ['evidenceRefs', 'reason'], reopen: ['reason'], duplicate: ['duplicateOf', 'reason'], reclassify: ['classification', 'reason'] };
    const historyReason = x => x.reason && x.reason !== x.action.type ? x.reason : '';
    const actions = b.allowedActions || [];
    main.innerHTML = `<div class="head"><h1>${esc(b.id)} ${pill(b.status)}</h1><a href="#/bugs">← 问题列表</a></div><p class="lead">${esc(b.title)}</p>
      <div class="notices">${!b.owner ? '<div class="notice">尚未分配负责人</div>' : ''}${b.waitingForInfo ? `<div class="notice">等待补充信息：${esc(b.waitingForInfo.reason)}</div>` : ''}${b.status === '待验证' ? '<div class="notice">上线后等待验证</div>' : ''}${queued ? `<div class="notice">${queued.completedAt ? queued.error ? `请求处理失败：${esc(queued.error)}` : '请求已处理' : '请求已提交，等待处理；刷新页面查看结果'}</div>` : ''}</div>
      <div class="split"><div class="stack"><section><h2>业务摘要</h2><div class="card doc">${b.summary ? md(b.summary) : ''}${b.card ? `<h3>实际情况</h3>${md(b.card.actual)}<h3>期望情况</h3>${md(b.card.expected)}<h3>影响</h3>${md(b.card.impact)}<h3>复现步骤</h3>${md((b.card.reproductionSteps || []).map(s => '- ' + s).join('\n'))}<h3>分析</h3>${md(b.card.analysis)}<h3>待确认</h3>${md((b.card.questions || []).map(s => '- ' + s).join('\n') || '无')}<p>建议分类：${esc(({ defect: '缺陷', usage: '使用问题', requirement: '需求', duplicate: '重复问题' })[b.card.suggestedClassification] || '待确认')}（待人工确认）</p><p>分析证据：${esc((b.card.evidenceRefs || []).join('、') || '无')}</p>` : b.summary ? '' : '<span class="muted">等待分诊填写摘要</span>'}</div></section>
      <details><summary>原始反馈与附件引用</summary><div class="card"><pre>${esc(b.raw)}</pre><p>${(b.originalEvidenceRefs || []).map(esc).join('<br>') || '无原始附件引用'}</p>${(b.supplements || []).map(x => `<p>${esc(fmtTs(x.at))}</p><pre>${esc(x.raw)}</pre><p>${(x.evidenceRefs || []).map(esc).join('<br>')}</p>`).join('')}</div></details>
      <section><h2>复现与定位</h2><div class="card">${b.reproduction ? `${esc(choiceLabels[b.reproduction.result] || b.reproduction.result)} · ${esc(b.reproduction.evidenceRefs.join('、'))}` : '暂无记录'}</div></section>
      <section><h2>修复与上线</h2><div class="card">工单：${esc(b.ticket || '未关联')}<br>修复版本：${esc(b.fixVersion || '未登记')}<br>上线版本：${esc(b.deployedVersion || '未登记')}<br>历史修复工单：${esc((b.ticketAttempts || []).map(x => x.ticket).join('、') || '无')}</div></section>
      <section><h2>验证与重开记录</h2><div class="card">${(b.history || []).filter(x => ['verify-pass', 'verify-fail', 'reopen'].includes(x.action.type)).map(x => `<p>第 ${esc(x.round)} 轮 · ${esc(labels[x.action.type])}${historyReason(x) ? ` · ${esc(historyReason(x))}` : ''}${x.action.evidenceRefs?.length ? ` · ${esc(x.action.evidenceRefs.join('、'))}` : ''}</p>`).join('') || '暂无记录'}</div></section>
      <section><h2>时间线</h2><ul class="timeline">${(b.history || []).map(x => `<li><span class="ts">${esc(fmtTs(x.at))}</span><span>${esc(labels[x.action.type] || x.action.type)} · ${esc(x.actor)} · ${esc(x.from || '登记')} → ${esc(x.to)} ${esc(historyReason(x))}</span></li>`).join('')}</ul></section></div>
      <aside class="stack"><div class="card">项目：${esc(b.project)}<br>严重程度：${esc(choiceLabels[b.severity] || b.severity)}<br>优先级：${esc(choiceLabels[b.priority] || b.priority)}<br>负责人：${esc(b.owner || '未分配')}<br>更新：${esc(fmtTs(b.updatedAt))}</div>
      <section><h2>当前可执行操作</h2><div class="card">${actions.length ? `<form id="bugAction"><label>操作<select name="action">${actions.filter(a => labels[a]).map(a => `<option value="${esc(a)}">${esc(labels[a])}</option>`).join('')}</select></label><div id="bugActionFields"></div><button class="primary">提交</button></form>` : '当前没有可执行操作'}</div></section></aside></div>`;
    const form = $('#bugAction'); if (!form) return;
    const drawFields = () => { const action = form.elements.action.value; const snapshot = action === 'fix-ready' ? `当前工单：${esc(b.ticket)}。登记后进入待上线，仍需上线与验证。` : action === 'deploy' ? `修复版本：${esc(b.fixVersion)}` : action.startsWith('verify-') ? `验证第 ${esc(b.round)} 轮 · 修复版本 ${esc(b.fixVersion)} · 上线版本 ${esc(b.deployedVersion)}` : ''; $('#bugActionFields').innerHTML = (snapshot ? `<p class="muted">${snapshot}</p>` : '') + (fields[action] || []).map(key => { const required = (requiredFields[action] || []).includes(key); const label = action === 'verify-fail' && key === 'reason' ? '失败现象或原因' : fieldLabels[key]; return `<label>${label}${required ? '（必填）' : ''}${choices[key] ? `<select name="${key}" ${required ? 'required' : ''}><option value="">请选择</option>${choices[key].map(v => `<option value="${v}" ${b[key] === v ? 'selected' : ''}>${esc(choiceLabels[v] || v)}</option>`).join('')}</select>` : `<textarea name="${key}" ${required ? 'required' : ''}>${esc(['summary', 'owner'].includes(key) ? b[key] || '' : '')}</textarea>`}</label>`; }).join(''); };
    let pendingId;
    form.elements.action.onchange = () => { pendingId = undefined; drawFields(); }; form.oninput = () => { pendingId = undefined; }; drawFields();
    form.onsubmit = async e => { e.preventDefault(); const data = new FormData(form); const action = { type: data.get('action') }; for (const key of fields[action.type] || []) { const value = String(data.get(key) || '').trim(); if (value) action[key] = key === 'evidenceRefs' ? value.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : value; }
      if (action.type === 'fix-ready') action.ticket = b.ticket;
      if (action.type === 'deploy' || action.type.startsWith('verify-')) action.fixVersion = b.fixVersion; if (action.type.startsWith('verify-')) { action.round = b.round; action.deployedVersion = b.deployedVersion; }
      pendingId ||= crypto.randomUUID(); const button = form.querySelector('button'); button.disabled = true; try { const result = await post('/api/bugs/' + encodeURIComponent(id) + '/actions', { expectedRevision: b.revision, requestId: pendingId, action }); if (result.queued) sessionStorage.setItem('bug-request:' + id, pendingId); toast(result.queued ? '请求已提交，等待处理' : '已保存'); await bug(id); } catch (err) { toast(err.message, true); } finally { button.disabled = false; } };
  }

  // ---------- 试聊沙箱（免飞书本地体验） ----------
  let pgTimer;
  async function playground() {
    clearInterval(pgTimer);
    let state = await api('/api/playground/state');
    let activeRootId = '';
    let quotedMsg = null; // { id, label }

    main.innerHTML = `
      <div id="pgRoot" class="pg-shell">
        <div class="head">
          <div>
            <h1>试聊沙箱 <span class="pill info">免飞书本地体验</span></h1>
            <div class="muted small" style="margin-top:.25rem">直接复用真实确定性路由、0ms 快捷任务导表、只读诊断卡片与一键转需求闭环</div>
          </div>
          <div class="row">
            <label class="row small" style="gap:.4rem;width:auto">当前项目
              <select id="pgProject" style="width:auto;min-width:12rem"></select>
            </label>
            <button id="pgReset">清空对话</button>
          </div>
        </div>
        <div id="pgBanner"></div>
        <div id="pgPresets" class="pg-presets"></div>
        <div id="pgFeed" class="pg-feed"></div>
        <form id="pgForm" class="pg-composer card">
          <div id="pgCtxBar" class="pg-ctx" hidden></div>
          <div class="pg-input-row">
            <textarea id="pgInput" rows="2" placeholder="直接输入业务问题、快捷指令（如：同步店铺额度）或 /help，按 Enter 发送（Shift+Enter 换行）…"></textarea>
            <button type="submit" id="pgSend" class="primary">发送</button>
          </div>
        </form>
      </div>`;

    const renderCsvTables = (tables) => {
      if (!tables?.length) return '';
      return tables.map((t) => {
        const head = t.rows[0] || [];
        const body = t.rows.slice(1);
        return `<details class="pg-csv" open>
          <summary>📊 导出表格预览：<b>${esc(t.name)}</b>（共 ${Math.max(0, t.totalRows - 1)} 行数据）</summary>
          <div class="wrap" style="margin-top:.5rem">
            <table>
              <thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
              <tbody>${body.map((r) => `<tr>${head.map((_, i) => `<td>${esc(r[i] ?? '')}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${Math.max(1, head.length)}" class="muted">无数据行</td></tr>`}</tbody>
            </table>
          </div>
        </details>`;
      }).join('');
    };

    const renderMessage = (m) => {
      const ts = fmtTs(m.at).slice(11);
      const threadChip = m.rootId
        ? `<button type="button" class="pg-chip-link" data-pg-thread="${esc(m.rootId)}" title="切换到该子话题续聊">💬 ${esc(m.threadBadge || `子话题 #${m.rootId.slice(-6)}`)}</button>`
        : m.isThreadRoot && m.threadBadge
          ? `<button type="button" class="pg-chip-link" data-pg-thread="${esc(m.id)}">💬 进入 ${esc(m.threadBadge)}</button>`
          : '';
      const quoteBlock = m.quotedPreview
        ? `<div class="pg-quote-ref">❝ 引用：${esc(m.quotedPreview)}</div>`
        : '';

      if (m.kind === 'user') {
        return `<div class="pg-row user" data-msg-id="${esc(m.id)}">
          <div class="pg-bubble user">
            <div class="pg-meta"><span>本地体验者</span>${m.project ? pill(m.project) : ''}${threadChip}<span>${esc(ts)}</span></div>
            ${quoteBlock}
            <div class="pg-user-text">${esc(m.text || '')}</div>
            <div class="pg-msg-tools">
              <button type="button" class="pg-tool-btn" data-pg-quote="${esc(m.id)}" data-pg-label="${esc((m.text || '').slice(0, 36))}">❝ 引用追问</button>
            </div>
          </div>
        </div>`;
      }

      if (m.kind === 'progress') {
        return `<div class="pg-row bot" data-msg-id="${esc(m.id)}">
          <div class="pg-feishu-card blue pg-progress-card">
            <div class="pg-card-head">
              <span><span class="pg-pulse"></span>${esc(m.title || '正在分析…')}</span>
              <span class="small">${esc(ts)}</span>
            </div>
            <div class="pg-card-body">
              ${threadChip ? `<div style="margin-bottom:.4rem">${threadChip}</div>` : ''}
              <div class="pg-md">${outputMarkdown(m.text || '')}</div>
              ${m.footer ? `<div class="pg-note">${esc(m.footer)}</div>` : ''}
            </div>
          </div>
        </div>`;
      }

      if (m.kind === 'notice') {
        return `<div class="pg-row bot" data-msg-id="${esc(m.id)}">
          <div class="pg-notice">
            <div class="pg-meta">${pill(m.tag || '提示', m.isThreadRoot ? 'info' : '')}${threadChip}<span>${esc(ts)}</span></div>
            <div class="pg-md">${outputMarkdown(m.text || '')}</div>
            ${m.isThreadRoot ? `<div class="actions" style="margin-top:.45rem"><button type="button" data-pg-thread="${esc(m.id)}">💬 在此专属话题内继续对话</button></div>` : ''}
          </div>
        </div>`;
      }

      if (m.kind === 'choice') {
        return `<div class="pg-row bot" data-msg-id="${esc(m.id)}">
          <div class="pg-feishu-card orange">
            <div class="pg-card-head"><span>${esc(m.title || '请确认你的意思')}</span><span class="small">${esc(ts)}</span></div>
            <div class="pg-card-body">
              ${threadChip ? `<div style="margin-bottom:.4rem">${threadChip}</div>` : ''}
              <div class="pg-md">${outputMarkdown(m.text || '')}</div>
              ${m.resolvedAnswer
                ? `<div class="pg-note">✅ 已选择：<b>${esc(m.resolvedAnswer)}</b></div>`
                : `<div class="actions" style="margin-top:.75rem">${(m.options || []).map((opt, idx) =>
                    `<button type="button" class="${idx === 0 ? 'primary' : ''}" data-pg-choose="${esc(m.pendingKey)}" data-pg-answer="${esc(opt)}">${esc(opt)}</button>`
                  ).join('')}</div>`}
            </div>
          </div>
        </div>`;
      }

      if (m.kind === 'confirm') {
        const isGate = m.confirmMode === 'gate';
        return `<div class="pg-row bot" data-msg-id="${esc(m.id)}">
          <div class="pg-feishu-card orange">
            <div class="pg-card-head"><span>${esc(m.title || '请确认操作')}</span><span class="small">${esc(ts)}</span></div>
            <div class="pg-card-body">
              ${threadChip ? `<div style="margin-bottom:.4rem">${threadChip}</div>` : ''}
              <div class="pg-md">${outputMarkdown(m.text || '')}</div>
              ${m.detail ? `<details style="margin-top:.5rem"><summary class="small muted">查看完整决策材料</summary><div class="pg-md" style="margin-top:.4rem">${outputMarkdown(m.detail)}</div></details>` : ''}
              ${m.concerns?.length ? `<div class="pg-note">注意点：${esc(m.concerns.join('；'))}</div>` : ''}
              ${m.resolvedDecision
                ? `<div class="pg-note">${m.resolvedDecision.approved ? '✅ 已通过' : '✖ 已驳回/取消'}${m.resolvedDecision.note ? `（说明：${esc(m.resolvedDecision.note)}）` : ''}</div>`
                : `<div class="stack" style="gap:.5rem;margin-top:.75rem">
                    ${isGate ? `<input type="text" data-pg-note-for="${esc(m.pendingKey)}" placeholder="可选：补充意见或驳回修改说明…">` : ''}
                    <div class="actions">
                      <button type="button" class="primary" data-pg-confirm="${esc(m.pendingKey)}" data-pg-ok="true">${isGate ? '通过' : '确认执行'}</button>
                      <button type="button" class="${isGate ? 'danger' : ''}" data-pg-confirm="${esc(m.pendingKey)}" data-pg-ok="false">${isGate ? '驳回' : '取消'}</button>
                    </div>
                  </div>`}
            </div>
          </div>
        </div>`;
      }

      if (m.kind === 'output' && m.outputView) {
        const v = m.outputView;
        const targetThread = m.rootId || m.id;
        return `<div class="pg-row bot" data-msg-id="${esc(m.id)}">
          <div class="pg-feishu-card ${esc(v.color || 'turquoise')}">
            <div class="pg-card-head">
              <span>${esc(v.title)}</span>
              <span class="small">${esc(v.level === 'professional' ? '专业详版' : '简洁摘要')} · ${esc(ts)}</span>
            </div>
            <div class="pg-card-body">
              ${threadChip ? `<div style="margin-bottom:.45rem">${threadChip}</div>` : ''}
              <div class="pg-md">${v.requesterTag ? `<span class="pg-at">${esc(v.requesterTag)}</span> ` : ''}${outputMarkdown(v.markdown)}</div>
              ${renderCsvTables(m.csvTables)}
              ${v.sheetNote ? `<div class="pg-note">${esc(v.sheetNote)}</div>` : ''}
              ${v.escalatedTo ? `<div class="pg-note">已转交：${esc(v.escalatedTo)}</div>` : v.escalatedOptions?.length ? `<div class="pg-note">✅ 已转产品需求：${esc(v.escalatedOptions.join('、'))}</div>` : ''}
              <div class="actions" style="margin-top:.8rem">
                ${(v.buttons || []).map((b) =>
                  `<button type="button" data-pg-card-act='${esc(JSON.stringify(b.action))}'>${esc(b.label)}</button>`
                ).join('')}
                <button type="button" class="pg-subtle-btn" data-pg-thread="${esc(targetThread)}" data-pg-thread-title="${esc(v.title.slice(0, 28))}">💬 话题内追问</button>
                <button type="button" class="pg-subtle-btn" data-pg-quote="${esc(m.id)}" data-pg-label="${esc(v.title.slice(0, 32))}">❝ 引用追问</button>
              </div>
            </div>
          </div>
        </div>`;
      }

      return `<div class="pg-row bot" data-msg-id="${esc(m.id)}">
        <div class="pg-feishu-card ${esc(m.color || 'turquoise')}">
          <div class="pg-card-head"><span>${esc(m.title || '执行结果')}</span><span class="small">${esc(ts)}</span></div>
          <div class="pg-card-body">
            ${threadChip ? `<div style="margin-bottom:.4rem">${threadChip}</div>` : ''}
            <div class="pg-md">${outputMarkdown(m.text || '')}</div>
            ${renderCsvTables(m.csvTables)}
            ${m.footer ? `<div class="pg-note">${esc(m.footer)}</div>` : ''}
          </div>
        </div>
      </div>`;
    };

    const updateContextBar = () => {
      const bar = $('#pgCtxBar');
      if (!bar) return;
      const parts = [];
      if (activeRootId) {
        const rootMsg = state.messages.find((x) => x.id === activeRootId);
        const label = rootMsg?.threadBadge || rootMsg?.outputView?.title || rootMsg?.title || `#${activeRootId.slice(-6)}`;
        parts.push(`<span>💬 当前位于子话题：<b>${esc(String(label).slice(0, 40))}</b></span>`);
      }
      if (quotedMsg) {
        parts.push(`<span>❝ 引用消息：<b>${esc(quotedMsg.label)}</b></span>`);
      }
      if (!parts.length) {
        bar.hidden = true;
        bar.innerHTML = '';
        return;
      }
      bar.hidden = false;
      bar.innerHTML = `<div class="row between" style="width:100%"><div class="row small">${parts.join('<span class="muted">·</span>')}</div>
        <button type="button" id="pgClearCtx" class="small" style="padding:.2rem .6rem">切回群主线 ×</button></div>`;
      $('#pgClearCtx').onclick = () => {
        activeRootId = '';
        quotedMsg = null;
        updateContextBar();
      };
    };

    const syncPolling = () => {
      clearInterval(pgTimer);
      if (state.busy) {
        pgTimer = setInterval(async () => {
          if (!$('#pgRoot')) { clearInterval(pgTimer); return; }
          try {
            state = await api('/api/playground/state');
            drawFeedAndControls(false);
            if (!state.busy) clearInterval(pgTimer);
          } catch { /* ignore transient poll err */ }
        }, 1200);
      }
    };

    const drawFeedAndControls = (scrollToBottom = true) => {
      if (!$('#pgRoot')) return;
      const sel = $('#pgProject');
      sel.innerHTML = (state.projects || []).map((p) =>
        `<option value="${esc(p.alias)}" ${p.alias === state.selectedProject ? 'selected' : ''}>${esc(p.alias)}${p.isDemo ? '（内置演练仓）' : ''}</option>`
      ).join('');

      $('#pgBanner').innerHTML = state.feishuConfigured
        ? ''
        : `<div class="notice small">💡 当前尚未配置飞书自建应用，已自动启用内置演练样板仓 <b>demo-shop</b>。你可以直接点击下方预设词体验 0ms 导表、代码+快照联合诊断与多方案转需求；准备接入真实飞书群时在终端运行 <code>npm run init</code> 即可。</div>`;

      $('#pgPresets').innerHTML = (state.presets || []).map((p) =>
        `<button type="button" class="pg-preset" data-pg-preset="${esc(p.text)}">${esc(p.label)}${p.badge ? ` <span class="pg-badge">${esc(p.badge)}</span>` : ''}</button>`
      ).join('');

      const feed = $('#pgFeed');
      const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
      const hasProgressCard = (state.messages || []).some((m) => m.kind === 'progress');
      if (!state.messages?.length) {
        feed.innerHTML = `<div class="pg-empty muted">
          <p style="font-size:1.05rem;color:var(--text);margin-bottom:.4rem">👋 欢迎体验 Pipeline Orchestrator 本地试聊沙箱</p>
          <p>无需注册飞书开放平台应用、无需公网域名，在这里发送的每一句话都会走真实的编排器路由与卡片引擎：</p>
          <ul>
            <li>点上方 <b>「⚡ 示例店铺发品额度快照」</b>：0 模型调用、毫秒级输出双色摘要卡并内联预览导出的 CSV 表格；</li>
            <li>点 <b>「🔍 排查 ALX060816 缺颜色拦截根因」</b>：真实调用本机 Agent CLI 检索样板仓代码与数据快照，体验 <code>展开依据</code> 与 <code>📝 转产品需求</code>。</li>
          </ul>
        </div>`;
      } else {
        feed.innerHTML = state.messages.map(renderMessage).join('') +
          (state.busy && !hasProgressCard ? `<div class="pg-busy"><span class="dot warn"></span>Agent 正在本地工作区只读排查与生成结构化卡片…</div>` : '');
      }
      if (scrollToBottom || nearBottom) {
        feed.scrollTop = feed.scrollHeight;
      }
      updateContextBar();
      syncPolling();

      // 事件委托绑定
      $('#pgPresets').querySelectorAll('[data-pg-preset]').forEach((btn) => {
        btn.onclick = () => sendText(btn.dataset.pgPreset);
      });
      feed.querySelectorAll('[data-pg-thread]').forEach((btn) => {
        btn.onclick = () => {
          activeRootId = btn.dataset.pgThread;
          quotedMsg = null;
          updateContextBar();
          $('#pgInput')?.focus();
        };
      });
      feed.querySelectorAll('[data-pg-quote]').forEach((btn) => {
        btn.onclick = () => {
          quotedMsg = { id: btn.dataset.pgQuote, label: btn.dataset.pgLabel || btn.dataset.pgQuote };
          updateContextBar();
          $('#pgInput')?.focus();
        };
      });
      feed.querySelectorAll('[data-pg-card-act]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            const act = JSON.parse(btn.dataset.pgCardAct);
            state = await post('/api/playground/action', act);
            drawFeedAndControls(act.kind === 'escalate');
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        };
      });
      feed.querySelectorAll('[data-pg-choose]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            state = await post('/api/playground/action', {
              kind: 'choose',
              pendingKey: btn.dataset.pgChoose,
              answer: btn.dataset.pgAnswer,
            });
            drawFeedAndControls(true);
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        };
      });
      feed.querySelectorAll('[data-pg-confirm]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          const key = btn.dataset.pgConfirm;
          const noteEl = feed.querySelector(`[data-pg-note-for="${CSS.escape(key)}"]`);
          try {
            state = await post('/api/playground/action', {
              kind: 'confirm',
              pendingKey: key,
              approved: btn.dataset.pgOk === 'true',
              note: noteEl ? noteEl.value : undefined,
            });
            drawFeedAndControls(true);
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        };
      });
    };

    async function sendText(raw) {
      const textVal = String(raw ?? '').trim();
      if (!textVal) return;
      const input = $('#pgInput');
      const sendBtn = $('#pgSend');
      if (sendBtn) sendBtn.disabled = true;
      const payload = {
        text: textVal,
        project: $('#pgProject')?.value || state.selectedProject,
        rootId: activeRootId || undefined,
        quotedMessageId: quotedMsg?.id || undefined,
      };
      if (input && input.value.trim() === textVal) input.value = '';
      quotedMsg = null;
      try {
        state = await post('/api/playground/send', payload);
        drawFeedAndControls(true);
      } catch (err) {
        toast(err.message, true);
      } finally {
        if ($('#pgSend')) $('#pgSend').disabled = false;
        $('#pgInput')?.focus();
      }
    }

    $('#pgProject').onchange = async (e) => {
      try {
        state = await post('/api/playground/action', { kind: 'select-project', project: e.target.value });
        activeRootId = '';
        quotedMsg = null;
        drawFeedAndControls(false);
      } catch (err) {
        toast(err.message, true);
      }
    };
    $('#pgReset').onclick = async () => {
      if (state.messages?.length && !confirm('清空当前本地沙箱对话记录？')) return;
      try {
        state = await post('/api/playground/reset');
        activeRootId = '';
        quotedMsg = null;
        drawFeedAndControls(true);
        toast('沙箱会话已清空');
      } catch (err) {
        toast(err.message, true);
      }
    };
    $('#pgForm').onsubmit = (e) => {
      e.preventDefault();
      sendText($('#pgInput').value);
    };
    $('#pgInput').onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendText($('#pgInput').value);
      }
    };

    window.addEventListener('hashchange', () => clearInterval(pgTimer), { once: true });
    drawFeedAndControls(true);
  }

  // ---------- 路由 ----------
  const routes = [
    [/^$/, overview], [/^analytics$/, analytics], [/^playground$/, playground], [/^tickets$/, tickets], [/^tickets\/([^/]+)$/, ticket], [/^bugs$/, bugs], [/^bugs\/([^/]+)$/, bug], [/^reqs$/, reqs], [/^reqs\/([^/]+)$/, req],
    [/^docs(?:\/([^/]+)(?:\/([^/]+)(?:\/(.+))?)?)?$/, (a, t, f) => docs(a, t === '-' ? undefined : t, f)],
    [/^output-settings$/, outputSettings], [/^outputs$/, outputs], [/^outputs\/([^/]+)$/, outputDetail],
    [/^logs$/, logs], [/^env$/, env], [/^projects$/, projects], [/^stages$/, stages], [/^agents$/, agents], [/^rbac$/, rbac], [/^restart$/, restart],
  ];
  async function route() {
    const h = location.hash.replace(/^#\/?/, '');
    const top = h.split('/')[0];
    for (const a of document.querySelectorAll('.side a')) a.classList.toggle('on', a.dataset.route === top);
    for (const [re, fn] of routes) {
      const m = re.exec(h);
      if (m) {
        try { await fn(...m.slice(1).map((x) => (x ? decodeURIComponent(x) : x))); } catch (e) { main.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
        return;
      }
    }
    location.hash = '#/';
  }
  window.addEventListener('hashchange', route);
  $('#logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.reload(); };
  route();
})();
