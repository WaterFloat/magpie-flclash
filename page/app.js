(async () => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let S = {};
  let busy = false;
  let curGroup = '';
  let curRoutingProvider = '';
  let routingRenderKey = '';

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
    renderRouting();
    $('logs').textContent = (st.logs || []).join('\n') || '暂无日志';
  }

  const ROUTING_LABELS = {
    provider: {
      default: '默认（不接管 / 恢复原值）',
      direct: '直连',
      global: '跟随全局',
      group: '分组',
      node: '节点',
    },
    model: {
      default: '默认（跟随供应商）',
      direct: '直连',
      global: '跟随全局',
      group: '分组',
      node: '节点',
    },
  };
  const ROUTING_BADGES = {
    default: '默认',
    direct: '直连',
    global: '全局',
    group: '分组',
    node: '节点',
    custom: '自定义',
  };

  function routingBadgeText(info) {
    if (info.pending) {
      const suffix = info.pendingReason === 'missing' ? ' · 分组或节点缺失'
        : info.pendingReason === 'unavailable' ? ' · 配置无法确认'
        : ' · 待核心启动';
      return routingBadgeBody(info) + suffix;
    }
    return routingBadgeBody(info);
  }

  function routingBadgeBody(info) {
    if (info.kind === 'group') return '分组 · ' + (info.group || info.node || '跟随当前');
    if (info.kind === 'node') return '节点 · ' + (info.group ? info.group + ' / ' : '') + (info.node || '跟随当前');
    return ROUTING_BADGES[info.kind] || info.kind || '默认';
  }

  function routingChoiceFor(info) {
    return ['default', 'direct', 'global', 'group', 'node'].includes(info.kind) ? info.kind : 'custom';
  }

  function renderRouting() {
    const r = S.routing;
    const warn = $('routingWarn');
    if (!r) {
      warn.hidden = false;
      warn.textContent = '分流配置尚未就绪（等待宿主返回状态）。';
      $('routingProviders').innerHTML = '';
      $('routingDetail').innerHTML = '';
      routingRenderKey = '';
      return;
    }
    const search = ($('routingSearch').value || '').trim().toLowerCase();
    const providers = Array.isArray(r.providers) ? r.providers : [];
    const key = JSON.stringify(r) + '|' + curRoutingProvider + '|' + search;
    if (key === routingRenderKey) return;
    routingRenderKey = key;

    const notes = [];
    if (r.error) notes.push(r.error);
    if (r.profileError) notes.push('当前配置解析失败：' + r.profileError);
    if (r.providersError) notes.push(r.providersError);
    if (r.settingsError) notes.push(r.settingsError);
    if (!r.coreRunning) notes.push('核心未运行：分组/节点绑定的条目已自动回退为原值，启动核心后会自动重新绑定。');
    else if (!r.coreReady) notes.push('核心正在启动：分组/节点绑定的条目会在核心就绪后自动绑定。');
    if (r.nodesKnown === false && !r.profileError && r.activeProfileId) notes.push('当前配置的节点来自 proxy-providers，无法按分组或节点名绑定，只能选择默认 / 直连 / 跟随全局。');
    if (!r.activeProfileId && !r.profileError) notes.push('尚未选择配置：绑定分组/节点前请先在「配置」中添加并启用一个配置。');
    if (Array.isArray(r.missing) && r.missing.length) notes.push('当前配置缺少分组或节点：' + r.missing.join('、'));
    warn.hidden = notes.length === 0;
    warn.textContent = notes.join(' ');

    const box = $('routingProviders');
    const scrollTop = box.scrollTop;
    box.innerHTML = '';
    const filtered = providers.filter((p) => {
      if (!search) return true;
      return (p.name || '').toLowerCase().includes(search) || p.id.toLowerCase().includes(search);
    });
    if (providers.length === 0) {
      box.innerHTML = '<div class="fc-routing-empty">没有读到供应商列表。</div>';
      $('routingDetail').innerHTML = '';
      return;
    }
    if (!curRoutingProvider || !providers.some((p) => p.id === curRoutingProvider)) {
      curRoutingProvider = (filtered[0] || providers[0]).id;
    }
    for (const p of filtered) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fc-routing-provider' + (p.id === curRoutingProvider ? ' active' : '');
      btn.dataset.providerId = p.id;
      const text = document.createElement('span');
      text.className = 'fc-routing-name';
      const name = document.createElement('span');
      name.textContent = p.name || p.id;
      const id = document.createElement('span');
      id.className = 'fc-routing-id';
      id.textContent = p.id;
      text.appendChild(name);
      text.appendChild(id);
      btn.appendChild(text);
      const badge = document.createElement('span');
      badge.className = 'fc-routing-badge ' + routingChoiceFor(p) + (p.pending ? ' pending' : '');
      badge.textContent = routingBadgeText(p);
      btn.appendChild(badge);
      btn.addEventListener('click', () => {
        curRoutingProvider = p.id;
        routingRenderKey = '';
        renderRouting();
      });
      box.appendChild(btn);
    }
    box.scrollTop = scrollTop;
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'fc-routing-empty';
      empty.textContent = '没有匹配的供应商。';
      box.appendChild(empty);
    }
    const selected = filtered.find((p) => p.id === curRoutingProvider) || filtered[0] || null;
    renderRoutingDetail(selected, r);
  }

  function routingGroupNodes(r, group) {
    const nodes = r.groupNodes && typeof r.groupNodes === 'object' && !Array.isArray(r.groupNodes) ? r.groupNodes : null;
    if (!nodes || !group || !Array.isArray(nodes[group])) return [];
    return nodes[group].slice();
  }

  function routingGroupsFor(r, info) {
    const groups = Array.isArray(r.groups) ? r.groups.slice() : [];
    if (info && info.group && !groups.includes(info.group)) groups.unshift(info.group);
    return groups;
  }

  function routingControls(kind, target, r, info) {
    const wrap = document.createElement('div');
    wrap.className = 'fc-routing-controls';
    const choiceLabel = document.createElement('label');
    choiceLabel.textContent = kind === 'provider' ? '供应商级代理' : '模型级代理';
    const choiceSel = document.createElement('select');
    const labels = ROUTING_LABELS[kind];
    const currentChoice = routingChoiceFor(info);
    const known = r.nodesKnown !== false;
    const configuredGroups = Array.isArray(r.groups) ? r.groups : [];
    const levelAvailable = known && configuredGroups.length > 0;
    if (currentChoice === 'custom') {
      const custom = document.createElement('option');
      custom.value = 'custom';
      custom.disabled = true;
      custom.selected = true;
      custom.textContent = '当前：自定义（' + (info.custom || '未识别') + '）';
      choiceSel.appendChild(custom);
    }
    for (const value of ['default', 'direct', 'global', 'group', 'node']) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = labels[value];
      if ((value === 'group' || value === 'node') && !levelAvailable) opt.disabled = true;
      choiceSel.appendChild(opt);
    }
    if (currentChoice !== 'custom') choiceSel.value = currentChoice;

    const groupLabel = document.createElement('label');
    groupLabel.textContent = '一级 · 分组';
    const groupSel = document.createElement('select');
    const groups = routingGroupsFor(r, info);
    if (!levelAvailable) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = known
        ? '当前配置没有可用分组'
        : (!r.activeProfileId ? '尚未选择配置' : (r.profileError ? '配置解析失败' : '节点来自订阅，无法按分组绑定'));
      groupSel.appendChild(opt);
      if (info.group) {
        const missingOpt = document.createElement('option');
        missingOpt.value = info.group;
        missingOpt.disabled = true;
        missingOpt.textContent = info.group + '（当前配置缺失）';
        groupSel.appendChild(missingOpt);
        groupSel.value = info.group;
      }
    } else {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '选择分组…';
      groupSel.appendChild(opt);
      for (const name of groups) {
        const o = document.createElement('option');
        o.value = name;
        if (!configuredGroups.includes(name)) {
          o.disabled = true;
          o.textContent = name + '（当前配置缺失）';
        } else o.textContent = name;
        groupSel.appendChild(o);
      }
      if (info.group) groupSel.value = info.group;
    }

    const nodeLabel = document.createElement('label');
    nodeLabel.textContent = '二级 · 节点';
    const nodeSel = document.createElement('select');
    const fillNodes = () => {
      nodeSel.innerHTML = '';
      const group = groupSel.value || info.group || '';
      const nodes = routingGroupNodes(r, group);
      const first = document.createElement('option');
      first.value = '';
      first.textContent = group ? '请选择二级节点' : '请先选择分组';
      nodeSel.appendChild(first);
      for (const name of nodes) {
        const o = document.createElement('option');
        o.value = name;
        o.textContent = name;
        nodeSel.appendChild(o);
      }
      if (info.node) nodeSel.value = info.node;
    };
    fillNodes();
    const syncLevelEnabled = () => {
      const on = choiceSel.value === 'group' || choiceSel.value === 'node';
      groupSel.disabled = !levelAvailable || !on;
      nodeSel.disabled = !levelAvailable || choiceSel.value !== 'node' || !groupSel.value;
    };
    syncLevelEnabled();

    const apply = (choice, explicitGroup, explicitNode) => {
      if (busy) {
        banner('正在处理上一个操作，请稍候…');
        routingRenderKey = '';
        renderRouting();
        return;
      }
      const group = explicitGroup !== undefined ? explicitGroup : groupSel.value;
      const node = explicitNode !== undefined ? explicitNode : nodeSel.value;
      if (choice === 'group' || choice === 'node') {
        if (!group) {
          banner('请先在「一级 · 分组」中选择分组');
          choiceSel.value = currentChoice === 'custom' ? 'custom' : currentChoice;
          return;
        }
        if (choice === 'node' && !node) {
          banner('请先在「二级 · 节点」中选择节点');
          choiceSel.value = currentChoice === 'custom' ? 'custom' : currentChoice;
          return;
        }
      }
      const payload = kind === 'provider'
        ? { id: target.id, choice, group: (choice === 'group' || choice === 'node') ? group : undefined, node: choice === 'node' ? node : undefined }
        : { providerId: target.providerId, model: target.model, choice, group: (choice === 'group' || choice === 'node') ? group : undefined, node: choice === 'node' ? node : undefined };
      const cmd = kind === 'provider' ? 'routing.setProvider' : 'routing.setModel';
      Promise.resolve(send(cmd, payload)).finally(() => {
        routingRenderKey = '';
        renderRouting();
      });
    };
    groupSel.addEventListener('change', () => {
      fillNodes();
      syncLevelEnabled();
      const choice = choiceSel.value;
      if (choice === 'group' && groupSel.value) apply('group', groupSel.value, '');
      else if (choice === 'node' && groupSel.value) {
        if (nodeSel.value) apply('node', groupSel.value, nodeSel.value);
        else nodeSel.focus();
      }
    });
    choiceSel.addEventListener('change', () => {
      syncLevelEnabled();
      const choice = choiceSel.value;
      if (choice === 'group') {
        if (groupSel.value) apply('group', groupSel.value, '');
        else if (levelAvailable) groupSel.focus();
        return;
      }
      if (choice === 'node') {
        if (groupSel.value && nodeSel.value) apply('node', groupSel.value, nodeSel.value);
        else if (levelAvailable) (groupSel.value ? nodeSel : groupSel).focus();
        return;
      }
      apply(choice);
    });
    nodeSel.addEventListener('change', () => {
      if (choiceSel.value !== 'node' || !groupSel.value || !nodeSel.value) return;
      apply('node', groupSel.value, nodeSel.value);
    });
    choiceLabel.appendChild(choiceSel);
    groupLabel.appendChild(groupSel);
    nodeLabel.appendChild(nodeSel);
    wrap.appendChild(choiceLabel);
    wrap.appendChild(groupLabel);
    wrap.appendChild(nodeLabel);
    return wrap;
  }

  function routingInfoLine(info) {
    const parts = [];
    if (info.pending) {
      parts.push(info.pendingReason === 'missing'
        ? '已暂停：分组或节点不在当前配置中，现使用原值。'
        : info.pendingReason === 'unavailable'
          ? '已暂停：当前配置的节点无法预先确认（如使用 proxy-providers），现使用原值。'
          : '已暂停：核心未运行，现使用原值；核心启动后自动恢复绑定。');
    }
    if (info.managed && info.original) {
      const orig = info.original.had ? (info.original.value || '（空）') : '（未设置）';
      parts.push('接管前原值：' + orig);
    } else if (info.kind === 'custom') {
      parts.push('由 Magpie 自身或其他方式设置，本插件不会覆盖；选择下方选项即可接管。');
    } else if (info.kind === 'default') {
      parts.push('未被本插件接管。');
    }
    return parts.join(' ');
  }

  function renderRoutingDetail(provider, r) {
    const box = $('routingDetail');
    box.innerHTML = '';
    if (!provider) {
      box.innerHTML = '<div class="fc-routing-card fc-routing-empty">请选择一个供应商。</div>';
      return;
    }
    const card = document.createElement('div');
    card.className = 'fc-routing-card';
    const title = document.createElement('h3');
    title.className = 'fc-routing-title';
    title.textContent = provider.name || provider.id;
    const sub = document.createElement('div');
    sub.className = 'fc-routing-sub';
    sub.textContent = 'ID：' + provider.id + (provider.off ? ' · 已停用' : '') + (provider.managed ? ' · 由本插件接管' : '');
    card.appendChild(title);
    card.appendChild(sub);
    card.appendChild(routingControls('provider', { id: provider.id }, r, provider));
    const info = routingInfoLine(provider);
    if (info) {
      const note = document.createElement('div');
      note.className = 'fc-routing-note';
      note.textContent = info;
      card.appendChild(note);
    }
    box.appendChild(card);

    const models = Array.isArray(provider.models) ? provider.models : [];
    const mcard = document.createElement('div');
    mcard.className = 'fc-routing-card';
    const mtitle = document.createElement('h3');
    mtitle.className = 'fc-routing-title';
    mtitle.textContent = '模型级代理（' + models.length + '）';
    const msub = document.createElement('div');
    msub.className = 'fc-routing-sub';
    msub.textContent = '仅覆盖本供应商下的单个模型；未单独设置的模型沿用供应商级设置。';
    mcard.appendChild(mtitle);
    mcard.appendChild(msub);
    if (models.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'fc-routing-empty';
      empty.textContent = '该供应商没有内联模型列表。';
      mcard.appendChild(empty);
    } else {
      const list = document.createElement('div');
      list.className = 'fc-routing-models';
      for (const m of models) {
        const row = document.createElement('div');
        row.className = 'fc-routing-model';
        const head = document.createElement('div');
        head.className = 'fc-routing-model-head';
        const name = document.createElement('span');
        name.className = 'fc-routing-model-name';
        name.textContent = m.model;
        name.title = m.key;
        const badge = document.createElement('span');
        badge.className = 'fc-routing-badge ' + routingChoiceFor(m) + (m.pending ? ' pending' : '');
        badge.textContent = routingBadgeText(m);
        head.appendChild(name);
        head.appendChild(badge);
        row.appendChild(head);
        row.appendChild(routingControls('model', { providerId: provider.id, model: m.model }, r, m));
        const line = routingInfoLine(m);
        if (line) {
          const note = document.createElement('div');
          note.className = 'fc-routing-note';
          note.textContent = line;
          row.appendChild(note);
        }
        list.appendChild(row);
      }
      mcard.appendChild(list);
    }
    box.appendChild(mcard);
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
    if (b.dataset.tab === 'logs' || b.dataset.tab === 'routing') send('status');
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
  $('routingSearch').addEventListener('input', () => { routingRenderKey = ''; renderRouting(); });
  $('routingReset').addEventListener('click', () => {
    if (busy) { banner('正在处理上一个操作，请稍候…'); return; }
    if (!confirm('恢复所有由本插件接管的供应商/模型代理为接管前的原值？')) return;
    send('routing.restore').then(() => { routingRenderKey = ''; renderRouting(); });
  });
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
