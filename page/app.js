(async () => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let S = {};
  let busy = false;
  let curGroup = '';

  function loadState() {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'state.js?v=' + Date.now();
      s.onload = () => { const v = window.__MAGPIE_FLCLASH_STATE__ || {}; s.remove(); resolve(v); };
      s.onerror = () => { s.remove(); reject(new Error('state.js failed')); };
      document.head.appendChild(s);
    });
  }

  async function send(cmd, args) {
    if (busy) return;
    busy = true;
    const before = (await loadState()).generatedAt;
    const myCmdId = Date.now() + '-' + Math.random().toString(36).slice(2, 9);
    try {
      const o = (await magpie.options.get()) || {};
      await magpie.options.set(Object.assign({}, o, { cmd, args: args || undefined, cmdId: myCmdId }));
      const isLive = cmd === 'proxies.testAllLive';
      const deadline = Date.now() + (isLive ? 180000 : 12000);
      for (;;) {
        await new Promise((r) => setTimeout(r, 600));
        let s; try { s = await loadState(); } catch { s = null; }
        if (s && s.generatedAt) {
          S = s; render();
          // 普通命令：状态一变就完成。测速命令：等带本次 cmdId 的完成标记。
          // 完成有两种信号：显式 testDone，或进度 done 已到 total（多宿主写入
          // 顺序错乱时，滞后的 42/42 进度快照可能覆盖 testDone，二者都算完成，
          // 否则按钮会一直转到超时、节点行也一直不可点，看起来像锁死了）。
          if (isLive) {
            if (s.cmdId !== myCmdId || !s.last) continue;
            const p = s.last.testProgress;
            const doneAll = p && Number.isFinite(p.total) && Number(p.done) >= p.total;
            if (s.last.testDone || doneAll) break;
          }
          else if (s.generatedAt !== before) break;
        }
        if (Date.now() > deadline) { S = await loadState().catch(() => S); render(); break; }
      }
    } catch (e) {
      banner(e.message || String(e));
    } finally { busy = false; }
  }

  function banner(msg) {
    const el = $('banner');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  }

  function fmtRate(n) {
    n = Number(n) || 0;
    if (!n) return '0 B/s';
    const u = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(i ? 1 : 0) + ' ' + u[i];
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(i ? 1 : 0) + ' ' + u[i];
  }
  function delayClass(d) {
    if (!Number.isFinite(d) || d < 0) return '';
    return d < 200 ? 'good' : d < 600 ? 'warn' : 'bad';
  }

  function render() {
    const st = S.status || {};
    const running = !!st.running;
    const badge = $('badge');
    badge.textContent = running ? (st.ready === false ? '启动中' : '运行中') : (st.starting ? '启动中' : '已停止');
    badge.className = 'fc-chip ' + (running ? 'on' : 'off');
    banner(S.error || (st.lastError && running === false) || '');

    $('coreState').textContent = running ? (st.coreVersion || '运行中') : '已停止';
    $('coreVersion').textContent = st.coreVersion || (st.platform ? '平台 ' + st.platform : '');
    $('modeValue').textContent = st.mode || '—';
    $('profileValue').textContent = st.activeProfileName || '未选择';
    $('portValue').textContent = running ? `代理端口 ${st.mixedPort || ''} · 控制 ${st.controllerPort || ''}` : '';
    $('trafficValue').textContent = `↑ ${fmtRate(st.up)}  ↓ ${fmtRate(st.down)}`;
    $('totalValue').textContent = `累计 ↑ ${fmtBytes(st.upTotal)}  ↓ ${fmtBytes(st.downTotal)}`;
    $('proxyLine').textContent = 'Magpie 代理：' + (st.magpieProxy || '未设置') + (st.takeOverMagpie && running ? '（由本插件接管）' : '');
    $('takeOver').checked = !!st.takeOverMagpie;
    $('autoStart').checked = !!st.autoStart;
    const toggle = $('coreToggle');
    if (toggle) {
      toggle.dataset.cmd = running ? 'core.stop' : 'core.start';
      toggle.textContent = st.starting || (running && st.ready === false) ? '启动中…' : (running ? '停止' : '启动');
      toggle.disabled = busy || st.starting || (running && st.ready === false) || (!running && !st.activeProfileId);
    }
    document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === st.mode));

    renderProfiles();
    renderNodes();
    renderCurrentNodes();
    $('logs').textContent = (st.logs || []).join('\n') || '暂无日志';
  }

  function renderCurrentNodes() {
    const st = S.status || {};
    const node = st.currentNode;
    const name = $('currentNodeName');
    const src = $('currentNodeSrc');
    if (!node || !node.name || !st.running) {
      name.textContent = st.mode === 'direct' ? '直连（未走代理）' : '—';
      src.textContent = '';
      return;
    }
    name.textContent = node.name;
    src.textContent = node.source === 'active' ? '正在使用' : (node.source === 'selected' ? '已选择' : '');
  }

  function renderProfiles() {
    const list = (S.profiles && S.profiles.profiles) || [];
    const activeId = (S.profiles && S.profiles.activeId) || S.status?.activeProfileId;
    const box = $('pfList');
    box.innerHTML = '';
    if (!list.length) { box.textContent = '还没有配置。添加一个订阅链接或粘贴 YAML 即可开始。'; return; }
    list.forEach((p) => {
      const item = document.createElement('div');
      item.className = 'fc-item' + (p.id === activeId ? ' active' : '');
      const main = document.createElement('div');
      main.className = 'fc-item-main';
      main.innerHTML = `<div class="fc-item-name">${esc(p.name)} ${p.id === activeId ? '· 当前' : ''}</div>` +
        `<div class="fc-item-meta">${p.proxyCount || 0} 节点 · ${p.groupCount || 0} 分组 · ${p.type === 'url' ? '订阅' : 'YAML'}</div>`;
      const actions = document.createElement('div');
      actions.className = 'fc-item-actions';
      actions.appendChild(mkBtn(p.id === activeId ? '使用中' : '启用', () => send('profiles.activate', { id: p.id })));
      actions.appendChild(mkBtn('更新', () => send('profiles.update', { id: p.id })));
      actions.appendChild(mkBtn('删除', () => { if (confirm('删除配置 ' + p.name + '？')) send('profiles.delete', { id: p.id }); }));
      item.appendChild(main); item.appendChild(actions);
      box.appendChild(item);
    });
  }

  function renderNodes() {
    const px = S.proxies || {};
    const groups = px.groups || [];
    const sel = $('groupSelect');
    sel.innerHTML = '';
    if (!groups.length) { $('nodeList').textContent = px.running ? '正在读取节点…' : '核心未启动，先添加配置并启动。'; return; }
    groups.forEach((g) => {
      const o = document.createElement('option');
      o.value = g.name;
      o.textContent = g.name + ' (' + (g.nodes || []).length + ') · ' + (autoGroup(g) ? '自动' : '手动');
      sel.appendChild(o);
    });
    if (!curGroup || !groups.some((g) => g.name === curGroup)) curGroup = groups[0].name;
    sel.value = curGroup;
    const group = groups.find((g) => g.name === curGroup);
    const isAuto = autoGroup(group);
    const hint = $('groupHint');
    if (hint) {
      hint.className = 'fc-group-hint ' + (isAuto ? 'auto' : 'manual');
      hint.textContent = isAuto
        ? `「${group.name}」是自动测速分组，会自动选用最快的节点，不能手动指定。想手动控制请切换到标注「手动」的分组。`
        : `「${group.name}」是手动选择分组，点击节点即可切换。`;
    }
    const box = $('nodeList');
    box.innerHTML = '';
    const prog = (S.last && S.last.testProgress) || null;
    // 全部节点测完即退出测试态：即使最终 testDone 快照被滞后的进度快照覆盖，
    // 节点行也能恢复可点击，不会锁死。
    const doneAll = prog && Number.isFinite(prog.total) && Number(prog.done) >= prog.total;
    const testing = !!prog && !doneAll;
    (group.nodes || []).forEach((n) => {
      const row = document.createElement('div');
      row.className = 'fc-node' + (n.selected ? ' selected' : '');
      // 节点前的选择框：未选中空心、选中实心带勾（一个分组只能选一个节点）。
      const head = document.createElement('div');
      head.className = 'fc-node-head';
      const name = document.createElement('span'); name.className = 'fc-node-name'; name.textContent = n.name;
      head.appendChild(name);
      row.appendChild(head);
      const meta = document.createElement('div');
      meta.className = 'fc-node-meta';
      const type = document.createElement('span');
      type.className = 'fc-node-type';
      // 子组（URLTest/Selector）显示其当前选中的节点，跟 FlClash 卡片一致。
      const child = (group.nodes || []).find((x) => x.name === n.name);
      if (child && child.group && child.type && child.type !== 'Unknown') {
        const subGroup = groups.find((g) => g.name === n.name);
        type.textContent = child.type + (subGroup?.now ? '(' + subGroup.now + ')' : '');
      } else {
        type.textContent = n.type && n.type !== 'Unknown' ? n.type : '';
      }
      meta.appendChild(type);
      const d = document.createElement('span');
      const val = Number(n.delay);
      if (testing && prog.node === n.name) {
        row.classList.add('testing');
        d.className = 'fc-delay testing';
        d.textContent = '测速中…';
      } else if (testing && !(Number.isFinite(val) && val >= 0)) {
        d.className = 'fc-delay';
        d.textContent = '待测…';
      } else {
        d.className = 'fc-delay ' + (Number.isFinite(val) && val >= 0 ? delayClass(val) : '');
        d.textContent = Number.isFinite(val) && val >= 0 ? val + ' ms' : '未测';
      }
      meta.appendChild(d);
      row.appendChild(meta);
      const foot = document.createElement('div');
      foot.className = 'fc-node-foot';
      const check = document.createElement('span');
      check.className = 'fc-node-check' + (n.selected ? ' checked' : '');
      if (isAuto) check.classList.add('disabled');
      check.setAttribute('role', 'radio');
      check.setAttribute('aria-checked', n.selected ? 'true' : 'false');
      foot.appendChild(check);
      const bolt = document.createElement('span');
      bolt.className = 'fc-node-bolt';
      bolt.textContent = '⚡';
      bolt.title = '单独测速';
      bolt.addEventListener('click', (e) => {
        e.stopPropagation();
        if (testing) return;
        send('proxies.test', { name: n.name });
      });
      foot.appendChild(bolt);
      row.appendChild(foot);
      row.addEventListener('click', () => {
        if (testing) return;
        if (isAuto) { banner('这是自动测速分组，由内核自动选最快节点，无法手动指定。请切换到「手动」分组。'); return; }
        send('proxies.select', { group: curGroup, name: n.name });
      });
      box.appendChild(row);
    });
    if (testing) {
      const label = $('testGroupLabel');
      if (label) label.textContent = `测速中 ${prog.done}/${prog.total}`;
    }
  }

  function mkBtn(text, fn) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = text;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    return b;
  }
  function autoGroup(g) { return !!g && ['URLTest', 'Fallback', 'Relay'].includes(g.type); }
  function esc(s) { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; }

  document.querySelectorAll('[data-cmd]').forEach((b) => b.addEventListener('click', () => send(b.dataset.cmd)));
  document.querySelectorAll('.fc-tab').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.fc-tab').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.fc-tabpane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'logs') send('status');
  }));
  document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => send('settings.update', { mode: b.dataset.mode })));
  $('takeOver').addEventListener('change', (e) => send('settings.update', { takeOverMagpie: e.target.checked }));
  $('autoStart').addEventListener('change', (e) => send('settings.update', { autoStart: e.target.checked }));
  $('pfAdd').addEventListener('click', () => {
    const url = $('pfUrl').value.trim(), content = $('pfContent').value.trim(), name = $('pfName').value.trim();
    if (!url && !content) { banner('请填写订阅链接或粘贴 YAML'); return; }
    send('profiles.add', { url, content, name }).then(() => { $('pfUrl').value = ''; $('pfContent').value = ''; $('pfName').value = ''; });
  });
  $('groupSelect').addEventListener('change', (e) => { curGroup = e.target.value; renderNodes(); });
  $('testGroup').addEventListener('click', async () => {
    if (busy) return;
    const btn = $('testGroup');
    const label = $('testGroupLabel');
    // 立即反馈：点击瞬间就显示旋转图标 + 测速中，不等后端返回，确认点击已生效。
    btn.classList.add('testing');
    btn.disabled = true;
    label.textContent = '测速中…';
    try { await send('proxies.testAllLive', { group: curGroup || undefined }); }
    finally {
      btn.classList.remove('testing');
      btn.disabled = false;
      label.textContent = '测速全部分组';
    }
  });

  try { await magpie.ready; } catch {}
  try { S = await loadState(); render(); } catch (e) { banner(e.message || String(e)); }
  try { await send('status'); } catch {}
  setInterval(async () => { try { const s = await loadState(); if (s && s.generatedAt !== S.generatedAt) { S = s; render(); } } catch {} }, 2500);
})();
