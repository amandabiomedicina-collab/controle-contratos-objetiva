(function () {
  'use strict';

  const API_URL = 'api/contracts.php';
  const SYNC_INTERVAL_MS = 15000;
  const ALERT_WINDOW_DAYS = 30;

  function getTodayIso() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  const state = {
    user: null,
    contracts: [],
    loading: true,
    apiAvailable: true,
    lastUpdated: null,
    version: null,
    storage: '',
    refDateStr: getTodayIso(),
    search: '',
    alertFilters: [],
    ccFilters: [],
    statusFilters: [],
    tipoFilters: [],
    periodFilters: [],
    planoFilters: [],
    govFilters: [],
    sortField: 'alertRank',
    sortDir: 'asc',
    viewMode: 'table',
    radarMode: 'heatmap',
    planoQuickSearch: '',
    filtersOpen: false,
    lastFilteredCount: 0,
    govCollapsed: false,
    pageSize: 20,
    currentPage: 1,
    selectedId: null,
    editingId: null,
    summaryState: {
      contractId: null,
      fornecedor: '',
      summaryMd: '',
      provider: '',
      model: '',
      generatedBy: '',
      generatedAt: '',
      files: [],
      aiReady: false,
      activeProvider: 'gemini',
      activeModel: '',
      editing: false,
      generating: false
    }
  };

  let searchDebounceTimer = null;
  let syncTimer = null;

  // Helpers de data, moeda e segurança XSS
  function parseBrDate(str) {
    if (!str || typeof str !== 'string') return null;
    const m = str.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!m) return null;
    const d = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const y = parseInt(m[3], 10);
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return dt;
  }

  function parseIsoDate(isoStr) {
    if (!isoStr) return new Date();
    const parts = isoStr.split('-');
    if (parts.length !== 3) return new Date();
    return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
  }

  function brToIsoDate(brStr) {
    const dt = parseBrDate(brStr);
    if (!dt) return '';
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }

  function isoToBrDate(isoStr) {
    if (!isoStr) return '';
    const p = isoStr.split('-');
    if (p.length !== 3) return '';
    return `${p[2]}/${p[1]}/${p[0]}`;
  }

  function formatBrDate(dateObj) {
    if (!dateObj) return '—';
    const dd = String(dateObj.getDate()).padStart(2, '0');
    const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
    const yyyy = dateObj.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  }

  function formatTimestamp(isoStr) {
    if (!isoStr) return '—';
    const dt = new Date(isoStr);
    if (isNaN(dt.getTime())) return isoStr;
    return dt.toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }

  function formatCurrency(val) {
    if (val === null || val === undefined || isNaN(val)) return '—';
    return Number(val).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function parseDenunciaDias(denunciaStr) {
    const m = String(denunciaStr || '').match(/(\d+)/);
    if (!m) return 0;
    const n = parseInt(m[1], 10);
    return isNaN(n) || n < 0 ? 0 : n;
  }

  function subtractDays(dateObj, days) {
    return new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate() - days);
  }

  function getPdfUrl(id, download) {
    return `${API_URL}?file=1&id=${encodeURIComponent(id)}${download ? '&download=1' : ''}`;
  }

  function getPdfFileUrl(fileId, download) {
    return `${API_URL}?file=1&file_id=${encodeURIComponent(fileId)}${download ? '&download=1' : ''}`;
  }

  function showToast(msg, isError) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' is-error' : '');
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(function () {
      el.remove();
    }, 4000);
  }

  function updateSyncBadge(mode, text) {
    const pill = document.getElementById('sync-pill');
    const label = document.getElementById('sync-text');
    const lastEl = document.getElementById('last-updated-label');
    const syncBox = document.getElementById('sidebar-sync-box');
    if (pill && label) {
      pill.classList.remove('is-syncing', 'is-error');
      if (mode === 'syncing') pill.classList.add('is-syncing');
      if (mode === 'error') pill.classList.add('is-error');
      label.textContent = text;
    }
    const lastText = state.lastUpdated ? `Última alteração na base: ${formatTimestamp(state.lastUpdated)}` : 'Última alteração na base: —';
    if (lastEl && state.lastUpdated) {
      lastEl.textContent = lastText;
    }
    if (syncBox) {
      syncBox.title = `${text} · ${lastText}`;
    }
  }

  function formatCpfInput(val) {
    const d = String(val || '').replace(/\D+/g, '').slice(0, 11);
    if (d.length <= 3) return d;
    if (d.length <= 6) return `${d.slice(0, 3)}.${d.slice(3)}`;
    if (d.length <= 9) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`;
    return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  }

  function isValidCpfClient(val) {
    const d = String(val || '').replace(/\D+/g, '');
    if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
    for (let t = 9; t < 11; t++) {
      let sum = 0;
      for (let c = 0; c < t; c++) sum += parseInt(d[c], 10) * ((t + 1) - c);
      const digit = ((10 * sum) % 11) % 10;
      if (parseInt(d[t], 10) !== digit) return false;
    }
    return true;
  }

  function isValidCorpEmailClient(email) {
    return /^[a-z0-9._%+-]+@objetivaatacadista\.com\.br$/i.test(String(email || '').trim());
  }

  function updatePendingUsersBadge(count) {
    const badge = document.getElementById('pending-users-badge');
    if (!badge) return;
    const n = Number(count || 0);
    if (n > 0) {
      badge.textContent = String(n);
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }

  // ==================== AUTENTICAÇÃO ====================
  function switchAuthMode(mode, message) {
    const loginForm = document.getElementById('login-form');
    const setupForm = document.getElementById('setup-form');
    const regForm = document.getElementById('register-form');
    const forgotPanel = document.getElementById('forgot-panel');
    const title = document.getElementById('auth-title');
    const subtitle = document.getElementById('auth-subtitle');

    [loginForm, setupForm, regForm, forgotPanel].forEach(function (el) {
      if (el) el.style.display = 'none';
    });
    ['login-error', 'register-error', 'forgot-error', 'reset-error', 'setup-error'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.textContent = '';
    });
    ['login-success', 'register-success', 'forgot-success'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) { el.style.display = 'none'; el.textContent = ''; }
    });

    if (mode === 'setup') {
      if (title) title.textContent = 'Primeiro Acesso · Criar Administrador';
      if (subtitle) subtitle.textContent = 'Cadastre seu CPF e e-mail @objetivaatacadista.com.br para iniciar.';
      if (setupForm) setupForm.style.display = 'flex';
    } else if (mode === 'register') {
      if (title) title.textContent = 'Solicitar Acesso ao Painel';
      if (subtitle) subtitle.textContent = 'Seu cadastro será liberado pelo Administrador.';
      if (regForm) regForm.style.display = 'flex';
    } else if (mode === 'forgot') {
      if (title) title.textContent = 'Recuperar Senha';
      if (subtitle) subtitle.textContent = 'Código enviado ao seu e-mail @objetivaatacadista.com.br.';
      if (forgotPanel) forgotPanel.style.display = 'flex';
    } else {
      if (title) title.textContent = 'Controle e Alerta de Contratos';
      if (subtitle) subtitle.textContent = message || 'Acesse com seu CPF e senha cadastrada.';
      if (loginForm) loginForm.style.display = 'flex';
    }

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function showAuthScreen(needsSetup, message) {
    state.user = null;
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }

    const screen = document.getElementById('auth-screen');
    const appShell = document.getElementById('app-shell');
    if (appShell) appShell.style.display = 'none';
    if (screen) screen.classList.add('is-visible');
    closeMobileSidebar();
    switchAuthMode(needsSetup ? 'setup' : 'login', message);
  }

  function enterAuthenticatedApp(user, pendingCount) {
    state.user = user;
    const screen = document.getElementById('auth-screen');
    const appShell = document.getElementById('app-shell');
    if (screen) screen.classList.remove('is-visible');
    if (appShell) appShell.style.display = 'flex';

    const nameEl = document.getElementById('current-user-name');
    const roleEl = document.getElementById('current-user-role');
    const chipEl = document.getElementById('current-user-chip');
    const usersBtn = document.getElementById('btn-manage-users');
    const aiBtn = document.getElementById('btn-ai-config');
    const roleLabel = user.role === 'admin' ? 'Admin' : 'Editor';
    if (nameEl) nameEl.textContent = user.name;
    if (roleEl) roleEl.textContent = roleLabel;
    if (chipEl) chipEl.title = `${user.name} (${roleLabel})`;
    if (usersBtn) usersBtn.style.display = user.role === 'admin' ? 'flex' : 'none';
    if (aiBtn) aiBtn.style.display = user.role === 'admin' ? 'flex' : 'none';
    updatePendingUsersBadge(pendingCount || 0);
    updateSidebarToggleUi();
    updateThemeToggleUi();

    loadContracts(false);
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = setInterval(checkForRemoteUpdates, SYNC_INTERVAL_MS);
  }

  async function checkAuthStatus() {
    try {
      const resp = await fetch(`${API_URL}?auth=me&_=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error('API indisponível');
      const data = await resp.json();
      if (data.authenticated && data.user) {
        enterAuthenticatedApp(data.user, data.pending_users_count || 0);
      } else {
        showAuthScreen(Boolean(data.needs_setup));
      }
    } catch (err) {
      showAuthScreen(false, 'Sem conexão com o servidor. Inicie o iniciar-local.bat ou verifique a Hostinger.');
    }
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    const errEl = document.getElementById('login-error');
    const btn = document.getElementById('btn-login-submit');
    errEl.textContent = '';

    const cpf = document.getElementById('login-cpf').value.trim();
    const password = document.getElementById('login-password').value;
    if (!isValidCpfClient(cpf)) {
      errEl.textContent = 'Informe um CPF válido (11 dígitos).';
      return;
    }
    if (!password) {
      errEl.textContent = 'Digite sua senha.';
      return;
    }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?auth=login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cpf: cpf, password: password })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Falha no login.');
      document.getElementById('login-password').value = '';
      enterAuthenticatedApp(data.user, data.pending_users_count || 0);
      showToast(`Bem-vindo(a), ${data.user.name}!`, false);
    } catch (err) {
      errEl.textContent = err.message || 'CPF ou senha inválidos.';
    } finally {
      btn.disabled = false;
    }
  }

  async function handleSetupSubmit(event) {
    event.preventDefault();
    const errEl = document.getElementById('setup-error');
    const btn = document.getElementById('btn-setup-submit');
    errEl.textContent = '';

    const name = document.getElementById('setup-name').value.trim();
    const cpf = document.getElementById('setup-cpf').value.trim();
    const email = document.getElementById('setup-email').value.trim();
    const password = document.getElementById('setup-password').value;
    const confirm = document.getElementById('setup-password-confirm').value;

    if (!name) {
      errEl.textContent = 'Informe seu nome completo.';
      return;
    }
    if (!isValidCpfClient(cpf)) {
      errEl.textContent = 'Informe um CPF válido (11 dígitos).';
      return;
    }
    if (!isValidCorpEmailClient(email)) {
      errEl.textContent = 'Informe um e-mail corporativo @objetivaatacadista.com.br.';
      return;
    }
    if (password.length < 6) {
      errEl.textContent = 'A senha deve ter pelo menos 6 caracteres.';
      return;
    }
    if (password !== confirm) {
      errEl.textContent = 'As senhas digitadas não conferem.';
      return;
    }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?auth=setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, cpf: cpf, email: email, password: password })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao criar conta.');
      enterAuthenticatedApp(data.user, 0);
      showToast(`Conta administradora criada! Olá, ${data.user.name}.`, false);
    } catch (err) {
      errEl.textContent = err.message || 'Erro ao configurar conta inicial.';
    } finally {
      btn.disabled = false;
    }
  }

  async function handleRegisterSubmit(event) {
    event.preventDefault();
    const errEl = document.getElementById('register-error');
    const okEl = document.getElementById('register-success');
    const btn = document.getElementById('btn-register-submit');
    errEl.textContent = '';
    okEl.style.display = 'none';

    const name = document.getElementById('reg-name').value.trim();
    const cpf = document.getElementById('reg-cpf').value.trim();
    const email = document.getElementById('reg-email').value.trim();
    const password = document.getElementById('reg-password').value;
    const confirm = document.getElementById('reg-password-confirm').value;

    if (!name) { errEl.textContent = 'Informe seu nome completo.'; return; }
    if (!isValidCpfClient(cpf)) { errEl.textContent = 'Informe um CPF válido (11 dígitos).'; return; }
    if (!isValidCorpEmailClient(email)) { errEl.textContent = 'Use seu e-mail corporativo @objetivaatacadista.com.br.'; return; }
    if (password.length < 6) { errEl.textContent = 'A senha deve ter pelo menos 6 caracteres.'; return; }
    if (password !== confirm) { errEl.textContent = 'As senhas digitadas não conferem.'; return; }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?auth=register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, cpf: cpf, email: email, password: password })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Não foi possível enviar a solicitação.');
      document.getElementById('register-form').reset();
      okEl.textContent = data.message || 'Solicitação enviada! Aguarde o Administrador liberar o seu acesso.';
      okEl.style.display = 'block';
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function handleForgotSubmit(event) {
    event.preventDefault();
    const errEl = document.getElementById('forgot-error');
    const okEl = document.getElementById('forgot-success');
    const btn = document.getElementById('btn-forgot-submit');
    errEl.textContent = '';
    okEl.style.display = 'none';

    const cpf = document.getElementById('fg-cpf').value.trim();
    const email = document.getElementById('fg-email').value.trim();
    if (!isValidCpfClient(cpf)) { errEl.textContent = 'Informe um CPF válido.'; return; }
    if (!isValidCorpEmailClient(email)) { errEl.textContent = 'Informe seu e-mail @objetivaatacadista.com.br.'; return; }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?auth=forgot_password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cpf: cpf, email: email })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao solicitar código.');
      okEl.textContent = data.message;
      okEl.style.display = 'block';
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function handleResetSubmit(event) {
    event.preventDefault();
    const errEl = document.getElementById('reset-error');
    const btn = document.getElementById('btn-reset-submit');
    errEl.textContent = '';

    const cpf = document.getElementById('fg-cpf').value.trim();
    const code = document.getElementById('rs-code').value.trim();
    const nextPass = document.getElementById('rs-password').value;
    const confirmPass = document.getElementById('rs-password-confirm').value;

    if (!isValidCpfClient(cpf)) { errEl.textContent = 'Preencha o CPF no campo acima.'; return; }
    if (code.replace(/\D+/g, '').length !== 6) { errEl.textContent = 'Informe o código de 6 dígitos recebido no e-mail.'; return; }
    if (nextPass.length < 6) { errEl.textContent = 'A nova senha deve ter pelo menos 6 caracteres.'; return; }
    if (nextPass !== confirmPass) { errEl.textContent = 'As senhas não conferem.'; return; }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?auth=reset_password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cpf: cpf, code: code, new_password: nextPass })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao redefinir senha.');
      document.getElementById('reset-form').reset();
      switchAuthMode('login', 'Senha atualizada! Faça login com seu CPF e nova senha.');
      const loginOk = document.getElementById('login-success');
      if (loginOk) {
        loginOk.textContent = data.message;
        loginOk.style.display = 'block';
      }
      document.getElementById('login-cpf').value = formatCpfInput(cpf);
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function logout() {
    try {
      await fetch(`${API_URL}?auth=logout`, { method: 'POST' });
    } catch (e) {
      // ignora erro de rede ao sair
    }
    state.contracts = [];
    state.selectedId = null;
    closeDetailPanel();
    closeModal();
    closeGlobalHistoryModal();
    closeUsersModal();
    closePasswordModal();
    closeSummaryModal();
    closeAiConfigModal();
    showAuthScreen(false, 'Você saiu do painel com segurança.');
  }

  // ==================== GESTÃO DE USUÁRIOS & SENHA ====================
  async function openUsersModal() {
    const modal = document.getElementById('users-modal');
    if (!modal) return;
    document.getElementById('user-form-error').textContent = '';
    modal.classList.add('is-open');
    await loadUsersList();
  }

  function closeUsersModal() {
    const modal = document.getElementById('users-modal');
    if (modal) modal.classList.remove('is-open');
  }

  async function loadUsersList() {
    const listEl = document.getElementById('users-list');
    const pendBox = document.getElementById('pending-users-box');
    const pendList = document.getElementById('pending-users-list');
    if (!listEl) return;
    listEl.innerHTML = '<div class="user-row">Carregando usuários…</div>';
    try {
      const resp = await fetch(`${API_URL}?users=1&_=${Date.now()}`, { cache: 'no-store' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao carregar usuários');
      const users = data.users || [];
      updatePendingUsersBadge(data.pending_users_count || 0);

      const pending = users.filter(function (u) { return u.status === 'pending'; });
      const others = users.filter(function (u) { return u.status !== 'pending'; });

      if (pendBox && pendList) {
        if (pending.length) {
          pendBox.style.display = 'flex';
          pendList.innerHTML = pending.map(function (u) {
            return `<div class="user-row" style="background:#FFFFFF;">
              <div>
                <strong>${escapeHtml(u.name)}</strong> <span class="mono">(${escapeHtml(u.cpf)})</span>
                <div class="sub-meta" style="margin:2px 0 0;">${escapeHtml(u.email)} · Solicitado em ${escapeHtml(formatTimestamp(u.created_at))}</div>
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-excel btn-sm" onclick="window.ObjApp.approveUser(${u.id}, 'editor')">Liberar (Editor)</button>
                <button type="button" class="btn btn-primary btn-sm" onclick="window.ObjApp.approveUser(${u.id}, 'admin')">Liberar (Admin)</button>
                <button type="button" class="btn btn-danger btn-sm" onclick="window.ObjApp.rejectUser(${u.id})">Recusar</button>
              </div>
            </div>`;
          }).join('');
        } else {
          pendBox.style.display = 'none';
          pendList.innerHTML = '';
        }
      }

      listEl.innerHTML = others.map(function (u) {
        const isSelf = state.user && state.user.id === u.id;
        const roleLabel = u.role === 'admin' ? 'Administrador' : 'Editor';
        let statusBadge = '<span class="badge badge-vigente">Ativo</span>';
        if (u.status === 'rejected') statusBadge = '<span class="badge badge-vencido">Recusado</span>';
        else if (!u.active) statusBadge = '<span class="badge badge-status-closed">Desativado</span>';
        return `<div class="user-row${u.active ? '' : ' is-inactive'}">
          <div>
            <strong>${escapeHtml(u.name)}</strong> <span class="mono">(${escapeHtml(u.cpf)})</span>
            <div class="sub-meta" style="margin:2px 0 0;">${escapeHtml(u.email || 'Sem e-mail')} · ${roleLabel} ${statusBadge}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.resetUserPassword(${u.id}, '${escapeHtml(u.name)}')">Redefinir senha</button>
            ${isSelf ? '' : `<button type="button" class="btn ${u.active ? 'btn-danger' : 'btn-excel'} btn-sm" onclick="window.ObjApp.toggleUserActive(${u.id}, ${u.active ? 'false' : 'true'})">${u.active ? 'Desativar' : 'Liberar / Ativar'}</button>`}
          </div>
        </div>`;
      }).join('');
    } catch (err) {
      listEl.innerHTML = `<div class="user-row">${escapeHtml(err.message)}</div>`;
    }
  }

  async function approveUser(id, role) {
    try {
      const resp = await fetch(`${API_URL}?users=1&id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _method: 'PUT', id: id, status: 'approved', active: true, role: role })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao liberar acesso.');
      showToast('Acesso liberado com sucesso!', false);
      await loadUsersList();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function rejectUser(id) {
    if (!window.confirm('Deseja recusar esta solicitação de acesso?')) return;
    try {
      const resp = await fetch(`${API_URL}?users=1&id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _method: 'PUT', id: id, status: 'rejected', active: false })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao recusar solicitação.');
      showToast('Solicitação recusada.', false);
      await loadUsersList();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function handleCreateUser(event) {
    event.preventDefault();
    const errEl = document.getElementById('user-form-error');
    const btn = document.getElementById('btn-create-user');
    errEl.textContent = '';

    const payload = {
      name: document.getElementById('u-name').value.trim(),
      cpf: document.getElementById('u-cpf').value.trim(),
      email: document.getElementById('u-email').value.trim(),
      password: document.getElementById('u-password').value,
      role: document.getElementById('u-role').value
    };
    if (!payload.name) { errEl.textContent = 'Informe o nome completo.'; return; }
    if (!isValidCpfClient(payload.cpf)) { errEl.textContent = 'Informe um CPF válido (11 dígitos).'; return; }
    if (!isValidCorpEmailClient(payload.email)) { errEl.textContent = 'Use e-mail corporativo @objetivaatacadista.com.br.'; return; }
    if (payload.password.length < 6) { errEl.textContent = 'A senha deve ter pelo menos 6 caracteres.'; return; }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?users=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao cadastrar usuário.');
      document.getElementById('create-user-form').reset();
      showToast(`Usuário ${payload.name} cadastrado e liberado!`, false);
      await loadUsersList();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function toggleUserActive(id, nextActive) {
    try {
      const resp = await fetch(`${API_URL}?users=1&id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _method: 'PUT', id: id, status: nextActive ? 'approved' : 'disabled', active: nextActive })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao atualizar usuário.');
      showToast(nextActive ? 'Usuário liberado/reativado.' : 'Usuário desativado.', false);
      await loadUsersList();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function resetUserPassword(id, name) {
    const newPass = window.prompt(`Digite a nova senha (mínimo 6 caracteres) para ${name}:`);
    if (newPass === null) return;
    if (newPass.length < 6) {
      showToast('A senha deve ter pelo menos 6 caracteres.', true);
      return;
    }
    try {
      const resp = await fetch(`${API_URL}?users=1&id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _method: 'PUT', id: id, password: newPass })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao redefinir senha.');
      showToast(`Senha de ${name} redefinida com sucesso!`, false);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function openPasswordModal() {
    document.getElementById('password-form').reset();
    document.getElementById('password-error').textContent = '';
    document.getElementById('password-modal').classList.add('is-open');
  }

  function closePasswordModal() {
    document.getElementById('password-modal').classList.remove('is-open');
  }

  async function handlePasswordChange(event) {
    event.preventDefault();
    const errEl = document.getElementById('password-error');
    const btn = document.getElementById('btn-save-password');
    errEl.textContent = '';

    const currentPassword = document.getElementById('p-current').value;
    const newPassword = document.getElementById('p-new').value;
    const confirmPassword = document.getElementById('p-confirm').value;

    if (newPassword.length < 6) {
      errEl.textContent = 'A nova senha deve ter pelo menos 6 caracteres.';
      return;
    }
    if (newPassword !== confirmPassword) {
      errEl.textContent = 'A confirmação da nova senha não confere.';
      return;
    }

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?auth=change_password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: currentPassword, new_password: newPassword })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao atualizar senha.');
      closePasswordModal();
      showToast('Sua senha foi alterada com sucesso!', false);
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  function isContractInactive(statusText) {
    const s = String(statusText || '').toUpperCase().trim();
    return s === 'INATIVO' || s.startsWith('INATIVO ') || s.startsWith('INATIVO-') || s === 'FINALIZADO' || s === 'ENCERRADO' || s === 'CANCELADO';
  }

  // ==================== REGRA DE ALERTA: TÉRMINO - DENÚNCIA - 30 DIAS CORRIDOS ====================
  function getEnrichedContracts() {
    const refDate = parseIsoDate(state.refDateStr);
    const refYear = refDate.getFullYear();
    const nextYear = refYear + 1;
    const msPerDay = 86400000;

    return state.contracts.map(function (c) {
      const inactive = isContractInactive(c.status);
      const inicioDate = parseBrDate(c.inicio);
      const isIndet = String(c.termino || '').trim().toUpperCase() === 'INDETERMINADO';
      const terminoDate = isIndet ? null : parseBrDate(c.termino);
      const denunciaDias = parseDenunciaDias(c.denuncia);
      const denunciaMaior30 = denunciaDias > 30;

      let limiteDenunciaDate = null;
      let limiteDenunciaDisplay = 'Sem vencimento';
      let alertaDate = null;
      let alertaDisplay = 'Sem vencimento';
      let alertCategory = 'indeterminado';
      let alertLabel = 'Término Indeterminado';
      let alertSub = 'Vigência contínua';
      let alertRank = 5;
      let diffToTerm = null;
      let diffToDenuncia = null;
      let diffToAlert = null;
      let periodKey = 'indeterminado';

      if (!isIndet && terminoDate) {
        limiteDenunciaDate = subtractDays(terminoDate, denunciaDias);
        alertaDate = subtractDays(limiteDenunciaDate, ALERT_WINDOW_DAYS);

        limiteDenunciaDisplay = formatBrDate(limiteDenunciaDate);
        alertaDisplay = formatBrDate(alertaDate);

        diffToTerm = Math.round((terminoDate.getTime() - refDate.getTime()) / msPerDay);
        diffToDenuncia = Math.round((limiteDenunciaDate.getTime() - refDate.getTime()) / msPerDay);
        diffToAlert = Math.round((alertaDate.getTime() - refDate.getTime()) / msPerDay);
      }

      if (inactive) {
        alertCategory = 'inativo';
        alertLabel = 'Inativo / Finalizado';
        alertSub = 'Encerrado · mantido no histórico';
        alertRank = 6;
        periodKey = 'inativo';
      } else if (!isIndet && terminoDate) {
        if (diffToTerm < 0) {
          alertCategory = 'vencido';
          alertLabel = 'Vencido';
          alertSub = `Término há ${Math.abs(diffToTerm)}d`;
          alertRank = 1;
          periodKey = 'vencido';
        } else if (diffToAlert <= 0) {
          alertCategory = 'em-alerta';
          alertLabel = diffToDenuncia < 0 ? 'Denúncia Vencida' : 'Avaliar Agora';
          if (diffToDenuncia < 0) {
            alertSub = `Limite denúncia passou há ${Math.abs(diffToDenuncia)}d · Término em ${diffToTerm}d`;
          } else if (diffToDenuncia === 0) {
            alertSub = `Limite denúncia HOJE · Término em ${diffToTerm}d`;
          } else {
            alertSub = `Limite denúncia em ${diffToDenuncia}d · Término em ${diffToTerm}d`;
          }
          alertRank = 2;
          periodKey = 'em-alerta';
        } else if (diffToAlert <= 30) {
          alertCategory = 'proximo-alerta';
          alertLabel = 'Avaliação Próxima';
          alertSub = `Avaliar em ${diffToAlert}d · Denúncia em ${diffToDenuncia}d`;
          alertRank = 3;
          periodKey = '31-60d';
        } else {
          alertCategory = 'vigente';
          alertLabel = 'Vigente';
          alertSub = `Avaliar em ${diffToAlert}d`;
          alertRank = 4;
          const aYear = alertaDate.getFullYear();
          const aMonth = alertaDate.getMonth();
          if (aYear < nextYear) {
            periodKey = 'ano-atual';
          } else if (aYear === nextYear && aMonth <= 5) {
            periodKey = 'prox-s1';
          } else if (aYear === nextYear) {
            periodKey = 'prox-s2';
          } else {
            periodKey = 'futuro-mais';
          }
        }
      }

      return Object.assign({}, c, {
        isInactive: inactive,
        inicioTs: inicioDate ? inicioDate.getTime() : Number.MAX_SAFE_INTEGER,
        terminoTs: isIndet ? Number.MAX_SAFE_INTEGER : (terminoDate ? terminoDate.getTime() : Number.MAX_SAFE_INTEGER),
        limiteDenunciaTs: isIndet ? Number.MAX_SAFE_INTEGER : (limiteDenunciaDate ? limiteDenunciaDate.getTime() : Number.MAX_SAFE_INTEGER),
        limiteDenunciaDisplay: limiteDenunciaDisplay,
        alertaTs: isIndet ? Number.MAX_SAFE_INTEGER : (alertaDate ? alertaDate.getTime() : Number.MAX_SAFE_INTEGER),
        alertaDisplay: alertaDisplay,
        alertCategory: alertCategory,
        alertLabel: alertLabel,
        alertSub: alertSub,
        alertRank: alertRank,
        diffToTerm: diffToTerm,
        diffToDenuncia: diffToDenuncia,
        diffToAlert: diffToAlert,
        periodKey: periodKey,
        denunciaDias: denunciaDias,
        denunciaMaior30: denunciaMaior30
      });
    });
  }

  const ALERT_FILTER_OPTIONS = [
    { value: 'ativos', label: 'Somente Ativos' },
    { value: 'vencido', label: 'Vencido' },
    { value: 'em-alerta', label: 'Avaliar Agora (Em Alerta)' },
    { value: 'proximo-alerta', label: 'Avaliação Próxima (≤ 30d)' },
    { value: 'vigente', label: 'Vigente (> 30d p/ avaliar)' },
    { value: 'indeterminado', label: 'Término Indeterminado' },
    { value: 'inativo', label: 'Inativo / Finalizado' }
  ];

  function normalizePlanoName(plano) {
    const s = String(plano || '').trim();
    return (s && s !== '-') ? s : 'SEM PLANO INFORMADO';
  }

  function renderMultiFilterList(containerId, groupKey, items, selectedArr, countBadgeId) {
    const el = document.getElementById(containerId);
    if (!el) return;
    const badge = document.getElementById(countBadgeId);
    if (badge) {
      if (selectedArr.length > 0) {
        badge.textContent = String(selectedArr.length);
        badge.style.display = 'inline-flex';
      } else {
        badge.style.display = 'none';
      }
    }
    if (!items.length) {
      el.innerHTML = '<span class="sub-meta" style="margin:0;">Nenhuma opção encontrada.</span>';
      return;
    }
    el.innerHTML = items.map(function (it) {
      const checked = selectedArr.indexOf(it.value) !== -1;
      return `<button type="button" class="filter-pill-btn${checked ? ' is-checked' : ''}" aria-pressed="${checked ? 'true' : 'false'}" data-group="${escapeHtml(groupKey)}" data-val="${escapeHtml(it.value)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)">
        <span class="filter-pill-check" aria-hidden="true">${checked ? '✓' : ''}</span>
        <span>${escapeHtml(it.label)}</span>
        <span class="filter-pill-qty">${it.count}</span>
      </button>`;
    }).join('');
  }

  function populateFilterOptions() {
    const allEnriched = getEnrichedContracts();
    const ccCounts = {};
    const statusCounts = {};
    const tipoCounts = {};
    const planoCounts = {};
    const alertCounts = { ativos: 0, vencido: 0, 'em-alerta': 0, 'proximo-alerta': 0, vigente: 0, indeterminado: 0, inativo: 0 };

    allEnriched.forEach(function (c) {
      if (!c.isInactive) alertCounts.ativos++;
      if (alertCounts[c.alertCategory] !== undefined) alertCounts[c.alertCategory]++;
      if (c.cc) ccCounts[c.cc] = (ccCounts[c.cc] || 0) + 1;
      if (c.status) statusCounts[c.status] = (statusCounts[c.status] || 0) + 1;
      if (c.tipo) tipoCounts[c.tipo] = (tipoCounts[c.tipo] || 0) + 1;
      const pn = normalizePlanoName(c.plano);
      planoCounts[pn] = (planoCounts[pn] || 0) + 1;
    });

    const ccs = Object.keys(ccCounts).sort();
    const statuses = Object.keys(statusCounts).sort();
    const tipos = Object.keys(tipoCounts).sort();
    const planos = Object.keys(planoCounts).sort();

    // Limpa eventuais seleções que deixaram de existir na base
    state.ccFilters = state.ccFilters.filter(function (v) { return ccs.indexOf(v) !== -1; });
    state.statusFilters = state.statusFilters.filter(function (v) { return statuses.indexOf(v) !== -1; });
    state.tipoFilters = state.tipoFilters.filter(function (v) { return tipos.indexOf(v) !== -1; });
    state.planoFilters = state.planoFilters.filter(function (v) { return planos.indexOf(v) !== -1; });

    renderMultiFilterList(
      'filter-alert-list', 'alert',
      ALERT_FILTER_OPTIONS.map(function (o) { return { value: o.value, label: o.label, count: alertCounts[o.value] || 0 }; }),
      state.alertFilters, 'count-filter-alert'
    );
    renderMultiFilterList(
      'filter-status-list', 'status',
      statuses.map(function (v) { return { value: v, label: v, count: statusCounts[v] || 0 }; }),
      state.statusFilters, 'count-filter-status'
    );
    renderMultiFilterList(
      'filter-cc-list', 'cc',
      ccs.map(function (v) { return { value: v, label: v, count: ccCounts[v] || 0 }; }),
      state.ccFilters, 'count-filter-cc'
    );
    renderMultiFilterList(
      'filter-tipo-list', 'tipo',
      tipos.map(function (v) { return { value: v, label: v, count: tipoCounts[v] || 0 }; }),
      state.tipoFilters, 'count-filter-tipo'
    );
    const planoQuery = (state.planoQuickSearch || '').trim().toLowerCase();
    const visiblePlanos = planoQuery
      ? planos.filter(function (v) { return v.toLowerCase().indexOf(planoQuery) !== -1 || state.planoFilters.indexOf(v) !== -1; })
      : planos;
    renderMultiFilterList(
      'filter-plano-list', 'plano',
      visiblePlanos.map(function (v) { return { value: v, label: v, count: planoCounts[v] || 0 }; }),
      state.planoFilters, 'count-filter-plano'
    );

    function fillDatalist(id, list) {
      const dl = document.getElementById(id);
      if (!dl) return;
      dl.innerHTML = list.map(function (v) {
        return `<option value="${escapeHtml(v)}"></option>`;
      }).join('');
    }
    fillDatalist('dl-cc', ccs);
    fillDatalist('dl-status', Array.from(new Set(statuses.concat(['ATIVO', 'INATIVO', 'FINALIZADO', 'ENCERRADO', 'CANCELADO', 'EM RENOVAÇÃO']))).sort());
    fillDatalist('dl-tipo', Array.from(new Set(tipos.concat(['FIXA', 'VARIÁVEL', 'SEM CUSTO']))).sort());
    fillDatalist('dl-plano', planos.filter(function (p) { return p !== 'SEM PLANO INFORMADO'; }));
  }

  function getFilteredContracts(allEnriched) {
    const q = state.search.trim().toLowerCase();
    return allEnriched.filter(function (c) {
      if (state.alertFilters.length) {
        const matchAlert = state.alertFilters.some(function (af) {
          if (af === 'ativos') return !c.isInactive;
          return c.alertCategory === af;
        });
        if (!matchAlert) return false;
      }
      if (state.ccFilters.length && state.ccFilters.indexOf(c.cc) === -1) return false;
      if (state.statusFilters.length && state.statusFilters.indexOf(c.status) === -1) return false;
      if (state.tipoFilters.length && state.tipoFilters.indexOf(c.tipo) === -1) return false;
      if (state.periodFilters.length && state.periodFilters.indexOf(c.periodKey) === -1) return false;
      if (state.planoFilters.length) {
        const pNorm = normalizePlanoName(c.plano);
        if (state.planoFilters.indexOf(pNorm) === -1) return false;
      }
      if (state.govFilters.length) {
        const matchGov = state.govFilters.some(function (gf) {
          if (gf === 'sem-pdf') return !c.has_pdf && !c.isInactive;
          if (gf === 'sem-resumo') return !c.has_summary && !c.isInactive;
          if (gf === 'denuncia-longa') return c.denunciaMaior30 && !c.isInactive;
          return false;
        });
        if (!matchGov) return false;
      }

      if (q) {
        const hay = [
          c.fornecedor,
          c.cod,
          c.cnpj,
          c.objeto,
          c.cc,
          c.plano,
          c.status,
          c.termino,
          c.limiteDenunciaDisplay,
          c.alertaDisplay,
          c.anualObs,
          c.observacoes,
          c.pdf_name,
          c.updated_by
        ].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function getBadgeClass(alertCategory) {
    if (alertCategory === 'vencido') return 'badge-vencido';
    if (alertCategory === 'em-alerta') return 'badge-alerta';
    if (alertCategory === 'proximo-alerta') return 'badge-proximo';
    if (alertCategory === 'indeterminado') return 'badge-indet';
    if (alertCategory === 'inativo') return 'badge-inativo';
    return 'badge-vigente';
  }

  function getStatusBadgeClass(statusText) {
    const s = String(statusText || '').toUpperCase();
    if (s === 'ATIVO') return 'badge-status-ok';
    if (isContractInactive(s)) return 'badge-status-closed';
    return 'badge-status-warn';
  }

  function updateDashboard() {
    const skeleton = document.getElementById('loading-skeleton');
    if (skeleton) skeleton.style.display = state.loading ? 'flex' : 'none';
    if (state.loading) return;

    const allEnriched = getEnrichedContracts();

    let activeCount = 0;
    let vencidoCount = 0;
    let alertaCount = 0;
    let proximoCount = 0;
    let indetCount = 0;
    let inativoCount = 0;
    let totalMensalActive = 0;
    let totalAnualActive = 0;

    allEnriched.forEach(function (c) {
      if (c.isInactive) {
        inativoCount++;
        return;
      }
      activeCount++;
      if (c.alertCategory === 'vencido') vencidoCount++;
      if (c.alertCategory === 'em-alerta') alertaCount++;
      if (c.alertCategory === 'proximo-alerta') proximoCount++;
      if (c.alertCategory === 'indeterminado') indetCount++;
      totalMensalActive += (c.mensal || 0);
      totalAnualActive += (c.anual || 0);
    });

    document.getElementById('kpi-total-count').textContent = String(activeCount);
    document.getElementById('kpi-total-spend').textContent = `${formatCurrency(totalMensalActive)}/mês · ${formatCurrency(totalAnualActive)}/ano`;
    document.getElementById('kpi-vencido-count').textContent = String(vencidoCount);
    document.getElementById('kpi-alerta-count').textContent = String(alertaCount);
    document.getElementById('kpi-proximo-count').textContent = String(proximoCount);
    document.getElementById('kpi-indet-count').textContent = String(indetCount);
    const elInativo = document.getElementById('kpi-inativo-count');
    if (elInativo) elInativo.textContent = String(inativoCount);

    const urgentNotice = document.getElementById('urgent-notice');
    const urgentText = document.getElementById('urgent-notice-text');
    if (urgentText && urgentNotice) {
      const refBr = formatBrDate(parseIsoDate(state.refDateStr));
      urgentText.innerHTML = `Em <strong>${escapeHtml(refBr)}</strong>: <strong>${activeCount}</strong> ativo(s) (<strong>${vencidoCount}</strong> vencido(s), <strong>${alertaCount}</strong> para avaliar agora, <strong>${proximoCount}</strong> nos próx. 30d, <strong>${indetCount}</strong> indeterminado(s)) e <strong>${inativoCount}</strong> inativo(s)/finalizado(s) no histórico.`;
      urgentNotice.classList.toggle('has-urgent', vencidoCount > 0 || alertaCount > 0);
    }

    const kpiButtons = {
      all: { id: 'kpi-btn-all', cls: 'is-active-all' },
      vencido: { id: 'kpi-btn-vencido', cls: 'is-active-vencido' },
      'em-alerta': { id: 'kpi-btn-alerta', cls: 'is-active-alerta' },
      'proximo-alerta': { id: 'kpi-btn-proximo', cls: 'is-active-proximo' },
      indeterminado: { id: 'kpi-btn-indet', cls: 'is-active-indet' },
      inativo: { id: 'kpi-btn-inativo', cls: 'is-active-inativo' }
    };
    Object.keys(kpiButtons).forEach(function (k) {
      const btn = document.getElementById(kpiButtons[k].id);
      if (!btn) return;
      btn.classList.remove('is-active-all', 'is-active-vencido', 'is-active-alerta', 'is-active-proximo', 'is-active-indet', 'is-active-inativo');
      const isActive = (k === 'all' && state.alertFilters.length === 0) || (k !== 'all' && state.alertFilters.indexOf(k) !== -1);
      if (isActive) btn.classList.add(kpiButtons[k].cls);
    });

    populateFilterOptions();
    const filtered = getFilteredContracts(allEnriched);
    renderInsights(allEnriched, filtered);
    filtered.sort(function (a, b) {
      let va = a[state.sortField];
      let vb = b[state.sortField];

      if (state.sortField === 'mensal' || state.sortField === 'anual') {
        va = va === null ? -1 : va;
        vb = vb === null ? -1 : vb;
      }
      if (state.sortField === 'cod') {
        const na = parseInt(va, 10);
        const nb = parseInt(vb, 10);
        if (!isNaN(na) && !isNaN(nb)) {
          va = na;
          vb = nb;
        }
      }
      let cmp = 0;
      if (typeof va === 'number' && typeof vb === 'number') {
        cmp = va - vb;
      } else {
        cmp = String(va || '').localeCompare(String(vb || ''), 'pt-BR');
      }
      if (cmp === 0) cmp = a.alertaTs - b.alertaTs;
      return state.sortDir === 'asc' ? cmp : -cmp;
    });

    const sortFields = ['alertRank', 'status', 'fornecedor', 'centroCusto', 'mensal', 'anual'];
    sortFields.forEach(function (f) {
      const el = document.getElementById(`sort-${f}`);
      if (!el) return;
      const mapField = f === 'centroCusto' ? 'cc' : f;
      el.textContent = (state.sortField === mapField || state.sortField === f)
        ? (state.sortDir === 'asc' ? '▲' : '▼')
        : '';
    });

    let filtMensal = 0;
    let filtAnual = 0;
    filtered.forEach(function (c) {
      filtMensal += (c.mensal || 0);
      filtAnual += (c.anual || 0);
    });

    const totalFiltered = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalFiltered / state.pageSize));
    if (state.currentPage > totalPages) state.currentPage = totalPages;
    if (state.currentPage < 1) state.currentPage = 1;

    const startIdx = (state.currentPage - 1) * state.pageSize;
    const endIdx = Math.min(startIdx + state.pageSize, totalFiltered);
    const pageRows = filtered.slice(startIdx, endIdx);

    const summaryEl = document.getElementById('results-summary');
    if (summaryEl) {
      const chips = [];
      if (state.search.trim()) {
        chips.push(`<button type="button" class="active-filter-chip" onclick="window.ObjApp.clearSearchFilter()" title="Remover busca">Busca: "${escapeHtml(state.search.trim())}" ×</button>`);
      }
      const alertLabels = {
        ativos: 'Somente Ativos',
        vencido: 'Vencido',
        'em-alerta': 'Avaliar Agora',
        'proximo-alerta': 'Avaliação Próxima',
        vigente: 'Vigente',
        indeterminado: 'Indeterminado',
        inativo: 'Inativo / Finalizado'
      };
      state.alertFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="alert" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Situação: ${escapeHtml(alertLabels[val] || val)} ×</button>`);
      });
      state.statusFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="status" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Status: ${escapeHtml(val)} ×</button>`);
      });
      state.ccFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="cc" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Setor: ${escapeHtml(val)} ×</button>`);
      });
      state.tipoFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="tipo" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Tipo: ${escapeHtml(val)} ×</button>`);
      });
      state.periodFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="period" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Faixa: ${escapeHtml(val)} ×</button>`);
      });
      state.planoFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="plano" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Plano: ${escapeHtml(val)} ×</button>`);
      });
      const govLabels = { 'sem-pdf': 'Ativos sem PDF', 'sem-resumo': 'Ativos sem Resumo v2.0', 'denuncia-longa': 'Denúncia > 30 dias' };
      state.govFilters.forEach(function (val) {
        chips.push(`<button type="button" class="active-filter-chip" data-group="gov" data-val="${escapeHtml(val)}" onclick="window.ObjApp.toggleFilterValue(this.dataset.group, this.dataset.val)" title="Remover filtro">Governança: ${escapeHtml(govLabels[val] || val)} ×</button>`);
      });
      if (chips.length > 1) {
        chips.push('<button type="button" class="btn btn-ghost btn-sm" onclick="window.ObjApp.clearAllFilters()" style="padding:2px 6px; min-height:24px;">Limpar tudo</button>');
      }
      summaryEl.innerHTML = `<span>Exibindo <strong>${totalFiltered ? (startIdx + 1) : 0}–${endIdx}</strong> de <strong>${totalFiltered}</strong> contrato(s) filtrados (total base: ${allEnriched.length})</span> <span class="mono">Mensal filtrado: <strong>${formatCurrency(filtMensal)}</strong> · Anual filtrado: <strong>${formatCurrency(filtAnual)}</strong></span>${chips.join('')}`;
    }

    state.lastFilteredCount = totalFiltered;
    updateFiltersButtonUi(totalFiltered);

    renderTable(pageRows);
    renderCards(pageRows);
    renderPagination(totalFiltered, totalPages, startIdx, endIdx);
    updateEmptyState(totalFiltered === 0);

    if (state.selectedId !== null) {
      const found = allEnriched.find(function (c) { return c.id === state.selectedId; });
      if (found) renderDetailPanel(found, false);
      else closeDetailPanel();
    }

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function formatCompactCurrency(val) {
    const n = Number(val || 0);
    if (n >= 1000000) return `R$ ${(n / 1000000).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}M`;
    if (n >= 1000) return `R$ ${(n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}k`;
    return formatCurrency(n);
  }

  function renderInsights(allEnriched, filtered) {
    const list = Array.isArray(filtered) ? filtered : allEnriched;
    const totalAll = Math.max(1, allEnriched.length);
    const totalFilt = list.length;

    // 0. Barra informativa da visão Gráficos
    const tbInfo = document.getElementById('charts-toolbar-info');
    if (tbInfo) {
      let filtMensal = 0;
      let filtAnual = 0;
      list.forEach(function (c) {
        if (!c.isInactive) {
          filtMensal += (c.mensal || 0);
          filtAnual += (c.anual || 0);
        }
      });
      tbInfo.innerHTML = `Gráficos gerados com base em <strong>${totalFilt}</strong> contrato(s) filtrados (de ${allEnriched.length} na base) · Mensal ativo: <strong class="mono">${formatCurrency(filtMensal)}</strong> · Anual ativo: <strong class="mono">${formatCurrency(filtAnual)}</strong>`;
    }

    // 1. Gráfico de Rosca (Donut SVG) — Distribuição por Situação de Alerta
    const donutEl = document.getElementById('chart-status-donut');
    if (donutEl) {
      const slicesDef = [
        { key: 'vencido', label: 'Vencidos', color: '#E5484D' },
        { key: 'em-alerta', label: 'Avaliar Agora', color: '#F59E0B' },
        { key: 'proximo-alerta', label: 'Avaliação Próxima', color: '#2563EB' },
        { key: 'vigente', label: 'Vigentes (> 30d)', color: '#00965E' },
        { key: 'indeterminado', label: 'Indeterminados', color: '#60A5FA' },
        { key: 'inativo', label: 'Inativos / Finalizados', color: '#6B7280' }
      ];
      const sCounts = {};
      slicesDef.forEach(function (s) { sCounts[s.key] = 0; });
      list.forEach(function (c) {
        if (sCounts[c.alertCategory] !== undefined) sCounts[c.alertCategory]++;
      });

      if (totalFilt === 0) {
        donutEl.innerHTML = '<div class="charts-empty-note" style="grid-column:1/-1;">Nenhum contrato nos filtros atuais para exibir no gráfico.</div>';
      } else {
        const radius = 78;
        const circumference = 2 * Math.PI * radius;
        let offsetAcc = 0;
        const svgCircles = slicesDef.map(function (s) {
          const cnt = sCounts[s.key];
          if (!cnt) return '';
          const frac = cnt / totalFilt;
          const dashLen = frac * circumference;
          const seg = `<circle class="donut-segment" cx="110" cy="110" r="${radius}" fill="none" stroke="${s.color}" stroke-width="26" stroke-dasharray="${dashLen.toFixed(2)} ${(circumference - dashLen).toFixed(2)}" stroke-dashoffset="${(-offsetAcc).toFixed(2)}" onclick="window.ObjApp.setAlertFilter('${s.key}')"><title>${escapeHtml(s.label)}: ${cnt} (${Math.round(frac * 100)}%)</title></circle>`;
          offsetAcc += dashLen;
          return seg;
        }).join('');

        const legendHtml = slicesDef.map(function (s) {
          const cnt = sCounts[s.key];
          const pct = Math.round((cnt / totalFilt) * 100);
          const activeCls = state.alertFilters.indexOf(s.key) !== -1 ? ' is-active' : '';
          return `<button type="button" class="donut-legend-item${activeCls}" onclick="window.ObjApp.setAlertFilter('${s.key}')">
            <span class="donut-swatch" style="background:${s.color};"></span>
            <span>${escapeHtml(s.label)}</span>
            <span class="donut-legend-count">${cnt}</span>
            <span class="donut-legend-pct">${pct}%</span>
          </button>`;
        }).join('');

        donutEl.innerHTML = `
          <div class="donut-svg-wrap">
            <svg class="donut-svg" viewBox="0 0 220 220" role="img" aria-label="Distribuição de contratos por situação">
              <circle cx="110" cy="110" r="${radius}" fill="none" stroke="var(--obj-surface-page)" stroke-width="26"></circle>
              ${svgCircles}
            </svg>
            <div class="donut-center">
              <span class="donut-center-value">${totalFilt}</span>
              <span class="donut-center-label">Contratos</span>
            </div>
          </div>
          <div class="donut-legend">${legendHtml}</div>
        `;
      }
    }

    // 2. Radar para Avaliar Continuidade (-30d sobre Denúncia) — Mapa de Calor (Setor × Prazo) + Barras
    const refYear = parseIsoDate(state.refDateStr).getFullYear();
    const nextYear = refYear + 1;
    const periods = [
      { key: 'vencido', label: 'Vencidos', shortLabel: 'Vencidos', fillClass: 'fill-error', tone: 'error', dot: '#DC2626' },
      { key: 'em-alerta', label: 'Avaliar Agora', shortLabel: 'Agora', fillClass: 'fill-warning', tone: 'warning', dot: '#F59E0B' },
      { key: '31-60d', label: 'Avaliar em ≤ 30d', shortLabel: '≤ 30d', fillClass: '', tone: 'blue', dot: '#2563EB' },
      { key: 'ano-atual', label: `Restante de ${refYear}`, shortLabel: `Rest. ${refYear}`, fillClass: 'fill-green', tone: 'green', dot: '#00965E' },
      { key: 'prox-s1', label: `Avaliar 1º Sem/${nextYear}`, shortLabel: `1º Sem/${String(nextYear).slice(-2)}`, fillClass: 'fill-green', tone: 'green', dot: '#00965E' },
      { key: 'prox-s2', label: `Avaliar 2º Sem/${nextYear}`, shortLabel: `2º Sem/${String(nextYear).slice(-2)}`, fillClass: 'fill-green', tone: 'green', dot: '#00965E' },
      { key: 'futuro-mais', label: `Avaliar ${nextYear + 1} ou +`, shortLabel: `${nextYear + 1}+`, fillClass: '', tone: 'blue', dot: '#0E2E9B' },
      { key: 'indeterminado', label: 'Indeterminado', shortLabel: 'Indet.', fillClass: 'fill-indet', tone: 'indet', dot: '#38BDF8' },
      { key: 'inativo', label: 'Inativos / Finalizados', shortLabel: 'Inativos', fillClass: 'fill-inactive', tone: 'inactive', dot: '#64748B' }
    ];

    const counts = {};
    periods.forEach(function (p) { counts[p.key] = 0; });
    allEnriched.forEach(function (c) {
      if (counts[c.periodKey] !== undefined) counts[c.periodKey]++;
    });

    const visiblePeriods = periods.filter(function (p) {
      return p.key !== 'ano-atual' || counts[p.key] > 0 || state.periodFilters.indexOf('ano-atual') !== -1;
    });
    const maxP = Math.max(1, Math.max.apply(null, visiblePeriods.map(function (p) { return counts[p.key]; })));

    const timelineEl = document.getElementById('timeline-bars');
    if (timelineEl) {
      timelineEl.innerHTML = visiblePeriods.map(function (p) {
        const val = counts[p.key];
        const pctWidth = Math.round((val / maxP) * 100);
        const pctShare = Math.round((val / totalAll) * 100);
        const activeCls = state.periodFilters.indexOf(p.key) !== -1 ? ' is-active' : '';
        return `<button type="button" class="bar-row bar-row-rich${activeCls}" onclick="window.ObjApp.togglePeriodFilter('${p.key}')">
          <span class="bar-label" title="${escapeHtml(p.label)}">${escapeHtml(p.label)}</span>
          <span class="bar-track"><span class="bar-fill ${p.fillClass}" style="width: ${pctWidth}%;"></span></span>
          <span class="bar-meta-right"><span class="bar-count">${val}</span><span class="bar-pct">${pctShare}%</span></span>
        </button>`;
      }).join('');
    }

    // 3. Contratos por Centro de Custo (Quantidade + Valor Mensal Ativo)
    const ccMap = {};
    allEnriched.forEach(function (c) {
      if (!ccMap[c.cc]) ccMap[c.cc] = { cc: c.cc, count: 0, mensalAtivo: 0 };
      ccMap[c.cc].count++;
      if (!c.isInactive) ccMap[c.cc].mensalAtivo += (c.mensal || 0);
    });
    const ccList = Object.keys(ccMap).map(function (k) { return ccMap[k]; })
      .sort(function (a, b) { return b.count - a.count; });
    const maxCc = Math.max(1, ccList.length ? ccList[0].count : 1);

    // 2b. Renderização do Mapa de Calor (Centro de Custo × Faixa de Prazo)
    const heatmapEl = document.getElementById('timeline-heatmap');
    if (heatmapEl) {
      const matrix = {};
      const matrixMoney = {};
      let maxCellVal = 1;
      allEnriched.forEach(function (c) {
        const key = `${c.cc}|||${c.periodKey}`;
        matrix[key] = (matrix[key] || 0) + 1;
        if (!c.isInactive) matrixMoney[key] = (matrixMoney[key] || 0) + (c.mensal || 0);
        if (matrix[key] > maxCellVal) maxCellVal = matrix[key];
      });

      const headCols = visiblePeriods.map(function (p) {
        const activeCls = state.periodFilters.indexOf(p.key) !== -1 ? ' is-active' : '';
        return `<th>
          <button type="button" class="hm-head-btn${activeCls}" onclick="window.ObjApp.togglePeriodFilter('${p.key}')" title="Filtrar toda a faixa: ${escapeHtml(p.label)} (${counts[p.key]})">
            <span class="hm-head-dot" style="background:${p.dot};"></span>
            <span>${escapeHtml(p.shortLabel)}</span>
          </button>
        </th>`;
      }).join('');

      const bodyRows = ccList.map(function (item) {
        const rowActive = state.ccFilters.indexOf(item.cc) !== -1 ? ' is-active' : '';
        const cellsHtml = visiblePeriods.map(function (p) {
          const mKey = `${item.cc}|||${p.key}`;
          const cnt = matrix[mKey] || 0;
          const money = matrixMoney[mKey] || 0;
          if (!cnt) {
            return '<td><button type="button" class="hm-cell-btn is-zero" disabled tabindex="-1" aria-label="Nenhum contrato">—</button></td>';
          }
          const ratio = Math.sqrt(cnt / maxCellVal);
          const lvl = ratio > 0.76 ? 'lvl-4' : (ratio > 0.52 ? 'lvl-3' : (ratio > 0.28 ? 'lvl-2' : 'lvl-1'));
          const isSelected = (state.ccFilters.indexOf(item.cc) !== -1 && state.periodFilters.indexOf(p.key) !== -1) ? ' is-active' : '';
          const tip = `${item.cc} · ${p.label}: ${cnt} contrato(s)${money > 0 ? ` (${formatCurrency(money)}/mês)` : ''}`;
          return `<td>
            <button type="button" class="hm-cell-btn hm-tone-${p.tone} ${lvl}${isSelected}" data-cc="${escapeHtml(item.cc)}" data-period="${p.key}" onclick="window.ObjApp.toggleHeatmapCell(this.dataset.cc, this.dataset.period)" title="${escapeHtml(tip)}">${cnt}</button>
          </td>`;
        }).join('');

        return `<tr>
          <td>
            <button type="button" class="hm-row-btn${rowActive}" data-cc="${escapeHtml(item.cc)}" onclick="window.ObjApp.toggleCcFilter(this.dataset.cc)" title="Filtrar setor: ${escapeHtml(item.cc)} (${item.count})">${escapeHtml(item.cc)}</button>
          </td>
          ${cellsHtml}
          <td class="hm-total-cell">${item.count}</td>
        </tr>`;
      }).join('');

      const footCols = visiblePeriods.map(function (p) {
        return `<td class="hm-total-cell">${counts[p.key]}</td>`;
      }).join('');

      heatmapEl.innerHTML = `
        <table class="heatmap-table" aria-label="Mapa de calor de contratos por centro de custo e faixa de prazo">
          <thead>
            <tr>
              <th class="hm-col-cc">Centro de Custo</th>
              ${headCols}
              <th class="hm-col-total">Total</th>
            </tr>
          </thead>
          <tbody>${bodyRows}</tbody>
          <tfoot>
            <tr>
              <td class="hm-total-cell" style="text-align:left; padding-left:8px;">TOTAL POR FAIXA</td>
              ${footCols}
              <td class="hm-total-cell">${allEnriched.length}</td>
            </tr>
          </tfoot>
        </table>
        <div class="heatmap-legend">
          <span>Dica: clique em uma <strong>célula</strong> para cruzar Setor + Prazo, ou clique no título da coluna/linha.</span>
          <span class="heatmap-scale">
            <span>Menor concentração</span>
            <span class="hm-swatch hm-tone-blue lvl-1"></span>
            <span class="hm-swatch hm-tone-blue lvl-2"></span>
            <span class="hm-swatch hm-tone-blue lvl-3"></span>
            <span class="hm-swatch hm-tone-blue lvl-4"></span>
            <span>Maior concentração</span>
          </span>
        </div>
      `;
    }

    // Sincronizar visibilidade Mapa de Calor vs Barras
    if (heatmapEl && timelineEl) {
      const isHeatmap = state.radarMode !== 'bars';
      heatmapEl.style.display = isHeatmap ? 'flex' : 'none';
      timelineEl.style.display = isHeatmap ? 'none' : 'flex';
      const subEl = document.getElementById('radar-subtitle');
      if (subEl) {
        subEl.textContent = isHeatmap
          ? 'Mapa de calor por Setor × Faixa de Prazo · Clique em qualquer célula para filtrar'
          : 'Distribuição por faixa de prazo · Clique em uma barra para filtrar';
      }
    }

    const ccEl = document.getElementById('cc-bars');
    if (ccEl) {
      ccEl.innerHTML = ccList.map(function (item) {
        const pct = Math.round((item.count / maxCc) * 100);
        const activeCls = state.ccFilters.indexOf(item.cc) !== -1 ? ' is-active' : '';
        return `<button type="button" class="bar-row${activeCls}" data-cc="${escapeHtml(item.cc)}" onclick="window.ObjApp.toggleCcFilter(this.dataset.cc)">
          <span class="bar-label" title="${escapeHtml(item.cc)}">${escapeHtml(item.cc)}</span>
          <span class="bar-track"><span class="bar-fill" style="width: ${pct}%;"></span></span>
          <span class="bar-count">${item.count}</span>
        </button>`;
      }).join('');
    }

    // 4. Despesa Mensal por Plano Financeiro (ativos filtrados) + Mix Tipo Despesa
    const planoEl = document.getElementById('chart-plano-bars');
    const planoTotalEl = document.getElementById('chart-plano-total');
    if (planoEl) {
      const planoMap = {};
      let sumMensalAtivo = 0;
      list.forEach(function (c) {
        if (c.isInactive) return;
        const pName = (c.plano && c.plano.trim() && c.plano.trim() !== '-') ? c.plano.trim() : 'SEM PLANO INFORMADO';
        if (!planoMap[pName]) planoMap[pName] = { plano: pName, count: 0, mensal: 0 };
        planoMap[pName].count++;
        planoMap[pName].mensal += (c.mensal || 0);
        sumMensalAtivo += (c.mensal || 0);
      });
      const planoList = Object.keys(planoMap).map(function (k) { return planoMap[k]; })
        .sort(function (a, b) {
          if (b.mensal !== a.mensal) return b.mensal - a.mensal;
          return b.count - a.count;
        });

      const planoHintEl = document.getElementById('chart-plano-hint');
      if (planoTotalEl) {
        planoTotalEl.textContent = `${planoList.length} categoria(s) · Total mensal ativo: ${formatCurrency(sumMensalAtivo)}`;
      }

      if (!planoList.length) {
        planoEl.innerHTML = '<div class="charts-empty-note">Nenhum contrato ativo nos filtros atuais para agrupar por Plano Financeiro.</div>';
        if (planoHintEl) planoHintEl.style.display = 'none';
      } else {
        const maxMensal = Math.max(1, planoList[0].mensal || 1);
        planoEl.innerHTML = planoList.map(function (item, idx) {
          const rank = idx + 1;
          const widthPct = item.mensal > 0 ? Math.max(4, Math.round((item.mensal / maxMensal) * 100)) : 2;
          const sharePct = sumMensalAtivo > 0 ? Math.round((item.mensal / sumMensalAtivo) * 100) : 0;
          const activeCls = state.planoFilters.indexOf(item.plano) !== -1 ? ' is-active' : '';
          const fillCls = idx % 2 === 1 ? 'fill-green' : '';
          const rankCls = rank <= 3 ? ' is-top3' : '';
          return `<button type="button" class="bar-row bar-row-plano${activeCls}" data-plano="${escapeHtml(item.plano)}" onclick="window.ObjApp.togglePlanoFilter(this.dataset.plano)" title="#${rank} · ${escapeHtml(item.plano)}: ${formatCurrency(item.mensal)}/mês (${item.count} contrato(s))">
            <span class="bar-rank-badge${rankCls}">#${rank}</span>
            <span class="bar-label">${escapeHtml(item.plano)}</span>
            <span class="bar-track"><span class="bar-fill ${fillCls}" style="width: ${widthPct}%;"></span></span>
            <span class="bar-plano-meta">
              <span class="bar-plano-val">${formatCurrency(item.mensal)}/m</span>
              <span class="bar-plano-qty">${item.count} un.</span>
              <span class="bar-pct">${sharePct}%</span>
            </span>
          </button>`;
        }).join('');
        if (planoHintEl) {
          if (planoList.length > 10) {
            planoHintEl.textContent = `Exibindo ranking inicial dos 10 maiores · Role a lista para navegar pelos demais ${planoList.length - 10} plano(s)`;
            planoHintEl.style.display = 'flex';
          } else {
            planoHintEl.style.display = 'none';
          }
        }
      }
    }

    const mixEl = document.getElementById('chart-expense-mix');
    if (mixEl) {
      const tipoMap = {};
      list.forEach(function (c) {
        const k = (c.tipo || 'OUTRO').toUpperCase();
        tipoMap[k] = (tipoMap[k] || 0) + 1;
      });
      const palette = ['#0E2E9B', '#00965E', '#38BDF8', '#F59E0B', '#6B7280'];
      const tipos = Object.keys(tipoMap).map(function (k) { return { name: k, count: tipoMap[k] }; })
        .sort(function (a, b) { return b.count - a.count; });
      if (!tipos.length) {
        mixEl.innerHTML = '';
      } else {
        const segs = tipos.map(function (t, idx) {
          const w = (t.count / Math.max(1, totalFilt)) * 100;
          return `<span class="expense-mix-seg" style="width:${w.toFixed(2)}%; background:${palette[idx % palette.length]};" title="${escapeHtml(t.name)}: ${t.count}"></span>`;
        }).join('');
        const leg = tipos.map(function (t, idx) {
          const pct = Math.round((t.count / Math.max(1, totalFilt)) * 100);
          return `<span class="expense-mix-pill"><span class="donut-swatch" style="background:${palette[idx % palette.length]};"></span><strong>${escapeHtml(t.name)}</strong> ${t.count} (${pct}%)</span>`;
        }).join('');
        mixEl.innerHTML = `
          <span class="label">Composição por Tipo de Despesa</span>
          <div class="expense-mix-bar">${segs}</div>
          <div class="expense-mix-legend">${leg}</div>
        `;
      }
    }

    // 5. Painel de Governança Documental & Risco (base ativa consolidada)
    const govEl = document.getElementById('chart-governance-panel');
    if (govEl) {
      const ativos = allEnriched.filter(function (c) { return !c.isInactive; });
      const totalAtivos = ativos.length;
      const denom = Math.max(1, totalAtivos);

      let comPdf = 0;
      let totalArquivosPdf = 0;
      let comResumo = 0;
      let denunciaLonga = 0;
      let comObs = 0;
      let comTerminoDefinido = 0;
      let semInicioData = 0;
      const denunciaBuckets = {};

      ativos.forEach(function (c) {
        if (c.has_pdf) {
          comPdf++;
          totalArquivosPdf += (Array.isArray(c.files) && c.files.length) ? c.files.length : 1;
        }
        if (c.has_summary) comResumo++;
        if (c.denunciaMaior30) {
          denunciaLonga++;
          const diasKey = `${c.denunciaDias} dias`;
          denunciaBuckets[diasKey] = (denunciaBuckets[diasKey] || 0) + 1;
        }
        if (c.observacoes && c.observacoes.trim()) comObs++;
        if (c.alertCategory !== 'indeterminado') comTerminoDefinido++;
        if (!parseBrDate(c.inicio)) semInicioData++;
      });

      const semPdf = totalAtivos - comPdf;
      const semResumo = totalAtivos - comResumo;
      const pctPdf = Math.round((comPdf / denom) * 100);
      const pctResumo = Math.round((comResumo / denom) * 100);
      const pctDenLonga = Math.round((denunciaLonga / denom) * 100);
      const inativosTotal = allEnriched.length - totalAtivos;

      const denPills = Object.keys(denunciaBuckets)
        .sort(function (a, b) { return parseInt(a, 10) - parseInt(b, 10); })
        .map(function (k) {
          return `<span class="gov-mini-pill">${escapeHtml(k)}: <strong>${denunciaBuckets[k]}</strong></span>`;
        }).join('') || '<span class="gov-mini-pill">Nenhum contrato > 30 dias</span>';

      const govSummaryEl = document.getElementById('gov-collapsed-summary');
      if (govSummaryEl) {
        govSummaryEl.innerHTML = `
          <button type="button" class="gov-summary-pill" onclick="window.ObjApp.setGovFilter('sem-pdf', true)" title="Filtrar contratos ativos sem PDF">PDFs: <strong>${pctPdf}%</strong> (${semPdf} pend.)</button>
          <button type="button" class="gov-summary-pill" onclick="window.ObjApp.setGovFilter('sem-resumo', true)" title="Filtrar contratos ativos sem resumo v2.0">Resumos v2.0: <strong>${pctResumo}%</strong> (${semResumo} pend.)</button>
          <button type="button" class="gov-summary-pill" onclick="window.ObjApp.setGovFilter('denuncia-longa', true)" title="Filtrar contratos com denúncia > 30 dias">Denúncia &gt; 30d: <strong>${denunciaLonga}</strong></button>
        `;
      }

      govEl.innerHTML = `
        <article class="gov-card">
          <div class="gov-card-head">
            <span class="gov-card-title"><i data-lucide="file-text" width="15" height="15"></i> Cobertura de PDFs</span>
            <span class="badge ${pctPdf >= 80 ? 'badge-vigente' : 'badge-alerta'}">${pctPdf}%</span>
          </div>
          <div class="gov-card-kpi">
            <span class="gov-big-num">${comPdf}</span>
            <span class="gov-big-sub">de ${totalAtivos} ativos com PDF</span>
          </div>
          <div class="gov-progress-track"><div class="gov-progress-fill" style="width:${pctPdf}%;"></div></div>
          <div class="gov-detail-list">
            <div class="gov-detail-row"><span>Arquivos armazenados (originais/aditivos)</span><strong>${totalArquivosPdf}</strong></div>
            <div class="gov-detail-row"><span>Pendentes de anexo PDF</span><strong>${semPdf}</strong></div>
          </div>
          <div class="gov-card-foot">
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.setGovFilter('sem-pdf', true)" ${semPdf === 0 ? 'disabled' : ''}>
              <span>Ver ${semPdf} pendente(s)</span>
            </button>
          </div>
        </article>

        <article class="gov-card gov-tone-green">
          <div class="gov-card-head">
            <span class="gov-card-title"><i data-lucide="sparkles" width="15" height="15"></i> Fichas de Resumo v2.0</span>
            <span class="badge ${pctResumo >= 70 ? 'badge-vigente' : 'badge-proximo'}">${pctResumo}%</span>
          </div>
          <div class="gov-card-kpi">
            <span class="gov-big-num">${comResumo}</span>
            <span class="gov-big-sub">de ${totalAtivos} ativos resumidos</span>
          </div>
          <div class="gov-progress-track"><div class="gov-progress-fill" style="width:${pctResumo}%;"></div></div>
          <div class="gov-detail-list">
            <div class="gov-detail-row"><span>Com análise contratual salva</span><strong>${comResumo}</strong></div>
            <div class="gov-detail-row"><span>Aguardando geração de resumo</span><strong>${semResumo}</strong></div>
          </div>
          <div class="gov-card-foot">
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.setGovFilter('sem-resumo', true)" ${semResumo === 0 ? 'disabled' : ''}>
              <span>Ver ${semResumo} sem resumo</span>
            </button>
          </div>
        </article>

        <article class="gov-card gov-tone-warning">
          <div class="gov-card-head">
            <span class="gov-card-title"><i data-lucide="shield-alert" width="15" height="15"></i> Denúncia Sensível (&gt; 30d)</span>
            <span class="badge ${denunciaLonga > 0 ? 'badge-alerta' : 'badge-vigente'}">${pctDenLonga}%</span>
          </div>
          <div class="gov-card-kpi">
            <span class="gov-big-num">${denunciaLonga}</span>
            <span class="gov-big-sub">exigem aviso prévio longo</span>
          </div>
          <div class="gov-pills-wrap">${denPills}</div>
          <div class="gov-card-foot">
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.setGovFilter('denuncia-longa', true)" ${denunciaLonga === 0 ? 'disabled' : ''}>
              <span>Inspecionar na Grade</span>
            </button>
          </div>
        </article>

        <article class="gov-card gov-tone-indet">
          <div class="gov-card-head">
            <span class="gov-card-title"><i data-lucide="clipboard-check" width="15" height="15"></i> Qualidade Cadastral</span>
            <span class="badge badge-indet">${allEnriched.length} total</span>
          </div>
          <div class="gov-detail-list" style="margin-top:2px;">
            <div class="gov-detail-row"><span>Ativos com vigência definida</span><strong>${comTerminoDefinido}</strong></div>
            <div class="gov-detail-row"><span>Ativos sem data de início fixa</span><strong>${semInicioData}</strong></div>
            <div class="gov-detail-row"><span>Contratos com observações</span><strong>${comObs}</strong></div>
            <div class="gov-detail-row"><span>Inativos preservados no histórico</span><strong>${inativosTotal}</strong></div>
          </div>
          <div class="gov-card-foot">
            <button type="button" class="btn btn-ghost btn-sm" onclick="window.ObjApp.openGlobalHistoryModal()">
              <span>Abrir log de auditoria →</span>
            </button>
          </div>
        </article>
      `;
    }
  }

  function renderTable(rows) {
    const tbody = document.getElementById('contracts-tbody');
    if (!tbody) return;

    tbody.innerHTML = rows.map(function (c) {
      const badgeCls = getBadgeClass(c.alertCategory);
      const statusCls = getStatusBadgeClass(c.status);
      const isSelected = state.selectedId === c.id ? ' is-row-selected' : '';
      const rowInactive = c.isInactive ? ' is-row-inactive' : '';
      const anualDisplay = c.anual !== null ? formatCurrency(c.anual) : '—';
      const anualNote = c.anualObs ? `<span class="sub-meta">${escapeHtml(c.anualObs)}</span>` : '';

      return `<tr class="${isSelected}${rowInactive}" onclick="window.ObjApp.selectContract(${c.id}, true)" style="cursor: pointer;">
        <td>
          <span class="badge ${badgeCls}">${escapeHtml(c.alertLabel)}</span>
          <span class="sub-meta">${escapeHtml(c.alertSub)}</span>
        </td>
        <td class="col-status"><span class="badge ${statusCls}">${escapeHtml(c.status)}</span></td>
        <td class="col-fornecedor">${escapeHtml(c.fornecedor)}</td>
        <td class="col-objeto">${escapeHtml(c.objeto)}</td>
        <td class="col-cc">${escapeHtml(c.cc)}</td>
        <td class="col-plano">${escapeHtml(c.plano)}</td>
        <td class="col-num">${formatCurrency(c.mensal)}</td>
        <td class="col-num">${anualDisplay}${anualNote}</td>
        <td class="col-actions" onclick="event.stopPropagation()">
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" title="Visualizar ficha completa, datas, PDFs, resumo e histórico" onclick="window.ObjApp.selectContract(${c.id}, true)">
              <i data-lucide="eye" width="14" height="14"></i>
              <span>Visualizar</span>
            </button>
            <button type="button" class="icon-btn" title="Editar contrato" onclick="window.ObjApp.openEditModal(${c.id})">
              <i data-lucide="pencil" width="14" height="14"></i>
            </button>
            <button type="button" class="icon-btn" title="${c.isInactive ? 'Reativar contrato' : 'Inativar contrato finalizado'}" onclick="window.ObjApp.toggleContractActive(${c.id})">
              <i data-lucide="${c.isInactive ? 'rotate-ccw' : 'archive'}" width="14" height="14"></i>
            </button>
            <button type="button" class="icon-btn icon-btn-danger" title="Excluir contrato" onclick="window.ObjApp.confirmDelete(${c.id})">
              <i data-lucide="trash-2" width="14" height="14"></i>
            </button>
          </div>
        </td>
      </tr>`;
    }).join('');
  }

  function renderPagination(totalFiltered, totalPages, startIdx, endIdx) {
    const bar = document.getElementById('pagination-bar');
    const info = document.getElementById('pagination-info');
    const controls = document.getElementById('pagination-controls');
    if (!bar || !info || !controls) return;

    if (totalFiltered === 0 || state.viewMode === 'charts') {
      bar.style.display = 'none';
      return;
    }

    bar.style.display = 'flex';
    info.innerHTML = `Mostrando <strong>${startIdx + 1}–${endIdx}</strong> de <strong>${totalFiltered}</strong> contrato(s) · Página <strong>${state.currentPage}</strong> de <strong>${totalPages}</strong> (${state.pageSize} por página)`;

    const cur = state.currentPage;
    const pages = [];
    const windowSize = 2;
    let startPage = Math.max(1, cur - windowSize);
    let endPage = Math.min(totalPages, cur + windowSize);
    if (cur <= 3) endPage = Math.min(totalPages, 5);
    if (cur >= totalPages - 2) startPage = Math.max(1, totalPages - 4);

    for (let p = startPage; p <= endPage; p++) {
      pages.push(p);
    }

    let html = `
      <button type="button" class="page-btn" onclick="window.ObjApp.goToPage(1)" ${cur <= 1 ? 'disabled' : ''} title="Primeira página">«</button>
      <button type="button" class="page-btn" onclick="window.ObjApp.goToPage(${cur - 1})" ${cur <= 1 ? 'disabled' : ''}>Anterior</button>
    `;
    if (startPage > 1) {
      html += `<button type="button" class="page-btn" onclick="window.ObjApp.goToPage(1)">1</button>`;
      if (startPage > 2) html += '<span class="sub-meta" style="margin:0 4px;">…</span>';
    }
    pages.forEach(function (p) {
      html += `<button type="button" class="page-btn${p === cur ? ' is-current' : ''}" onclick="window.ObjApp.goToPage(${p})">${p}</button>`;
    });
    if (endPage < totalPages) {
      if (endPage < totalPages - 1) html += '<span class="sub-meta" style="margin:0 4px;">…</span>';
      html += `<button type="button" class="page-btn" onclick="window.ObjApp.goToPage(${totalPages})">${totalPages}</button>`;
    }
    html += `
      <button type="button" class="page-btn" onclick="window.ObjApp.goToPage(${cur + 1})" ${cur >= totalPages ? 'disabled' : ''}>Próxima</button>
      <button type="button" class="page-btn" onclick="window.ObjApp.goToPage(${totalPages})" ${cur >= totalPages ? 'disabled' : ''} title="Última página">»</button>
    `;
    controls.innerHTML = html;
  }

  function goToPage(pageNum) {
    state.currentPage = Math.max(1, Number(pageNum) || 1);
    updateDashboard();
    const tableSec = document.querySelector('.table-section');
    if (tableSec) tableSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderCards(rows) {
    const grid = document.getElementById('cards-grid');
    if (!grid) return;

    grid.innerHTML = rows.map(function (c) {
      const badgeCls = getBadgeClass(c.alertCategory);
      const statusCls = getStatusBadgeClass(c.status);
      const anualDisplay = c.anual !== null ? formatCurrency(c.anual) : (c.anualObs || '—');
      const denunciaTxt = c.denunciaMaior30 ? `${c.denuncia} (> 30 dias)` : c.denuncia;
      const files = Array.isArray(c.files) ? c.files : [];
      const pdfBlock = files.length
        ? `<div class="card-kv-full">
            <span class="label">Documentos PDF Anexados (${files.length})</span>
            <div class="pdf-files-stack" style="margin-top: 4px;">
              ${files.map(function (f) {
                return `<div class="pdf-actions-inline">
                  <a class="btn btn-secondary btn-sm" href="${getPdfFileUrl(f.id, false)}" target="_blank" rel="noopener">Abrir</a>
                  <a class="btn btn-excel btn-sm" href="${getPdfFileUrl(f.id, true)}">Baixar</a>
                  <span class="sub-meta" style="margin:0;"><strong>${escapeHtml(f.doc_type)}:</strong> ${escapeHtml(f.file_name)}</span>
                </div>`;
              }).join('')}
            </div>
          </div>`
        : '';

      return `<article class="contract-card state-${c.alertCategory}">
        <div class="card-header">
          <div>
            <span class="label">Cód. ${escapeHtml(c.cod)} · ${escapeHtml(c.cnpj)}</span>
            <h3 class="card-title">${escapeHtml(c.fornecedor)}</h3>
          </div>
          <span class="badge ${badgeCls}">${escapeHtml(c.alertLabel)}</span>
        </div>

        <div class="card-kv-grid">
          <div class="card-kv-full">
            <span class="label">Objeto do Contrato</span>
            <div class="card-val">${escapeHtml(c.objeto)}</div>
          </div>
          <div>
            <span class="label">Status</span>
            <div class="card-val"><span class="badge ${statusCls}">${escapeHtml(c.status)}</span></div>
          </div>
          <div>
            <span class="label">Centro de Custo / Tipo</span>
            <div class="card-val">${escapeHtml(c.cc)} · ${escapeHtml(c.tipo)}</div>
          </div>
          <div class="card-kv-full">
            <span class="label">Plano Financeiro</span>
            <div class="card-val">${escapeHtml(c.plano)}</div>
          </div>
          <div>
            <span class="label">Valor Mensal</span>
            <div class="card-val mono">${formatCurrency(c.mensal)}</div>
          </div>
          <div>
            <span class="label">Valor Anual</span>
            <div class="card-val mono">${anualDisplay}</div>
          </div>
          <div>
            <span class="label">Data Início / Término</span>
            <div class="card-val mono">${escapeHtml(c.inicio)} → <strong>${escapeHtml(c.termino)}</strong></div>
          </div>
          <div>
            <span class="label">Prazo / Limite Denúncia</span>
            <div class="card-val mono">${escapeHtml(denunciaTxt)} · <strong>${escapeHtml(c.limiteDenunciaDisplay)}</strong></div>
          </div>
          <div class="card-kv-full">
            <span class="label">Avaliar Continuidade (-30d sobre denúncia)</span>
            <div class="card-val mono"><strong>${escapeHtml(c.alertaDisplay)}</strong> (${escapeHtml(c.alertSub)})</div>
          </div>
          ${pdfBlock}
          ${c.observacoes ? `<div class="card-kv-full"><span class="label">Observações</span><div class="card-val">${escapeHtml(c.observacoes)}</div></div>` : ''}
        </div>

        <div class="card-footer">
          <span class="sub-meta" style="margin:0;">Por <strong>${escapeHtml(c.updated_by || 'Sistema')}</strong> em ${escapeHtml(formatTimestamp(c.updated_at))}</span>
          <div class="row-actions">
            <button type="button" class="btn ${c.has_summary ? 'btn-excel' : 'btn-primary'} btn-sm" onclick="window.ObjApp.openSummaryModal(${c.id})">${c.has_summary ? 'Abrir Resumo' : 'Resumo'}</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.toggleContractActive(${c.id})">${c.isInactive ? 'Reativar' : 'Inativar'}</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.openEditModal(${c.id})">Editar</button>
            <button type="button" class="btn btn-danger btn-sm" onclick="window.ObjApp.confirmDelete(${c.id})">Excluir</button>
          </div>
        </div>
      </article>`;
    }).join('');
  }

  function updateEmptyState(isEmpty) {
    const emptyEl = document.getElementById('empty-state');
    const tableViewport = document.getElementById('table-viewport');
    const cardsGrid = document.getElementById('cards-grid');
    const chartsView = document.getElementById('charts-view');
    if (!emptyEl || !tableViewport || !cardsGrid) return;

    if (state.viewMode === 'charts') {
      emptyEl.classList.remove('is-visible');
      tableViewport.style.display = 'none';
      cardsGrid.style.display = 'none';
      if (chartsView) chartsView.style.display = 'flex';
      return;
    }

    if (chartsView) chartsView.style.display = 'none';
    if (isEmpty) {
      emptyEl.classList.add('is-visible');
      tableViewport.style.display = 'none';
      cardsGrid.style.display = 'none';
    } else {
      emptyEl.classList.remove('is-visible');
      tableViewport.style.display = state.viewMode === 'table' ? 'block' : 'none';
      cardsGrid.style.display = state.viewMode === 'cards' ? 'grid' : 'none';
    }
  }

  function renderDetailPanel(c, loadHist) {
    const panel = document.getElementById('detail-panel');
    const title = document.getElementById('detail-title');
    const grid = document.getElementById('detail-grid');
    const actionsEl = document.getElementById('detail-actions');
    if (!panel || !title || !grid) return;

    title.textContent = `${c.fornecedor} (Cód. ${c.cod})`;
    const anualTxt = c.anual !== null ? formatCurrency(c.anual) : '—';
    const obsTxt = c.anualObs ? ` (${c.anualObs})` : '';
    const badgeCls = getBadgeClass(c.alertCategory);

    const files = Array.isArray(c.files) ? c.files : [];
    if (actionsEl) {
      actionsEl.innerHTML = `
        <button type="button" class="btn ${c.has_summary ? 'btn-excel' : 'btn-primary'} btn-sm" onclick="window.ObjApp.openSummaryModal(${c.id})">${c.has_summary ? 'Abrir Ficha de Resumo' : 'Gerar Ficha de Resumo'}</button>
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.toggleContractActive(${c.id})">${c.isInactive ? 'Reativar Contrato' : 'Inativar Contrato'}</button>
        <button type="button" class="btn btn-primary btn-sm" onclick="window.ObjApp.openEditModal(${c.id})">Editar contrato</button>
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.openDuplicateModal(${c.id})">Duplicar</button>
        <button type="button" class="btn btn-danger btn-sm" onclick="window.ObjApp.confirmDelete(${c.id})">Excluir</button>
        <button type="button" class="btn btn-ghost btn-sm" onclick="window.ObjApp.closeDetailPanel()">Fechar</button>
      `;
    }

    const pdfInfo = files.length
      ? `<div class="pdf-files-stack" style="margin-top:4px;">
          ${files.map(function (f) {
            return `<div class="pdf-actions-inline">
              <a class="btn btn-secondary btn-sm" href="${getPdfFileUrl(f.id, false)}" target="_blank" rel="noopener">Abrir</a>
              <a class="btn btn-excel btn-sm" href="${getPdfFileUrl(f.id, true)}">Baixar</a>
              <span class="mono" style="font-size:12px;"><strong>${escapeHtml(f.doc_type)}:</strong> ${escapeHtml(f.file_name)}</span>
            </div>`;
          }).join('')}
        </div>`
      : '<span class="sub-meta" style="margin:0;">Nenhum PDF anexado (clique em "Editar contrato" para anexar o contrato original e eventuais aditivos).</span>';

    grid.innerHTML = `
      <div><span class="label">Situação da Avaliação</span><div><span class="badge ${badgeCls}">${escapeHtml(c.alertLabel)}</span> <span class="mono">${escapeHtml(c.alertSub)}</span></div></div>
      <div><span class="label">Status Contratual</span><div>${escapeHtml(c.status)}</div></div>
      <div><span class="label">CNPJ / CPF</span><div class="mono">${escapeHtml(c.cnpj)}</div></div>
      <div><span class="label">Centro de Custo / Tipo</span><div>${escapeHtml(c.cc)} · ${escapeHtml(c.tipo)}</div></div>
      <div style="grid-column: 1 / -1;"><span class="label">Objeto Completo do Contrato</span><div>${escapeHtml(c.objeto)}</div></div>
      <div><span class="label">Plano Financeiro</span><div>${escapeHtml(c.plano)}</div></div>
      <div><span class="label">Valor Mensal / Anual</span><div class="mono">${formatCurrency(c.mensal)} / ${anualTxt}${escapeHtml(obsTxt)}</div></div>
      <div><span class="label">Data Início → Data Término</span><div class="mono">${escapeHtml(c.inicio)} → <strong>${escapeHtml(c.termino)}</strong></div></div>
      <div><span class="label">Prazo / Limite de Denúncia</span><div class="mono">${escapeHtml(c.denuncia)} · <strong>${escapeHtml(c.limiteDenunciaDisplay)}</strong></div></div>
      <div><span class="label">Avaliar Continuidade (-30d)</span><div class="mono"><strong>${escapeHtml(c.alertaDisplay)}</strong></div></div>
      <div><span class="label">Criado por / em</span><div class="mono">${escapeHtml(c.created_by || 'Importação Inicial')} · ${escapeHtml(formatTimestamp(c.created_at))}</div></div>
      <div><span class="label">Última alteração por / em</span><div class="mono"><strong>${escapeHtml(c.updated_by || 'Importação Inicial')}</strong> · ${escapeHtml(formatTimestamp(c.updated_at))}</div></div>
      <div style="grid-column: 1 / -1;"><span class="label">Documento PDF do Contrato</span>${pdfInfo}</div>
      <div style="grid-column: 1 / -1;"><span class="label">Observações do Contrato</span><div>${c.observacoes ? escapeHtml(c.observacoes) : '—'}</div></div>
    `;
    panel.classList.add('is-open');

    if (loadHist) loadContractHistory(c.id);
  }

  function formatHistoryItemsHtml(items, showContractId) {
    return items.map(function (h) {
      const actionMap = {
        CREATE: { cls: 'hist-create', label: 'Criado' },
        UPDATE: { cls: 'hist-update', label: 'Editado' },
        DELETE: { cls: 'hist-delete', label: 'Excluído' }
      };
      const act = actionMap[h.action] || { cls: 'hist-update', label: h.action };
      let diffHtml = '';
      if (h.action === 'UPDATE' && h.changes && typeof h.changes === 'object') {
        diffHtml = Object.keys(h.changes).map(function (field) {
          const pair = h.changes[field];
          return `<div><strong>${escapeHtml(field)}:</strong> "${escapeHtml(pair.de ?? '—')}" → "${escapeHtml(pair.para ?? '—')}"</div>`;
        }).join('');
      }
      const idPrefix = showContractId ? `<span class="mono">#${escapeHtml(h.contract_id)}</span> · ` : '';
      const author = h.user_name ? `Por <strong>${escapeHtml(h.user_name)}</strong> · ` : '';
      return `<li class="history-item">
        <div class="history-meta">
          <span><span class="history-action-badge ${act.cls}">${act.label}</span>${idPrefix}${escapeHtml(h.summary || h.action)}</span>
          <span class="mono">${author}${escapeHtml(formatTimestamp(h.created_at))}</span>
        </div>
        ${diffHtml ? `<div class="history-diff">${diffHtml}</div>` : ''}
      </li>`;
    }).join('');
  }

  async function loadContractHistory(contractId) {
    const listEl = document.getElementById('detail-history-list');
    if (!listEl) return;
    listEl.innerHTML = '<li class="history-item">Carregando histórico de alterações…</li>';
    try {
      const resp = await fetch(`${API_URL}?history=1&id=${encodeURIComponent(contractId)}&_=${Date.now()}`, { cache: 'no-store' });
      if (resp.status === 401) return showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
      if (!resp.ok) throw new Error('Falha ao buscar histórico');
      const data = await resp.json();
      const items = Array.isArray(data.history) ? data.history : [];
      if (!items.length) {
        listEl.innerHTML = '<li class="history-item">Registro inicial da carteira (ainda sem alterações manuais).</li>';
        return;
      }
      listEl.innerHTML = formatHistoryItemsHtml(items, false);
    } catch (err) {
      listEl.innerHTML = '<li class="history-item">Não foi possível carregar o histórico agora.</li>';
    }
  }

  async function openGlobalHistoryModal() {
    const modal = document.getElementById('history-modal');
    const listEl = document.getElementById('global-history-list');
    const countEl = document.getElementById('global-history-count');
    if (!modal || !listEl) return;

    modal.classList.add('is-open');
    listEl.innerHTML = '<li class="history-item">Carregando registro de alterações…</li>';
    if (countEl) countEl.textContent = 'Buscando histórico no banco…';

    try {
      const resp = await fetch(`${API_URL}?history=1&_=${Date.now()}`, { cache: 'no-store' });
      if (resp.status === 401) {
        closeGlobalHistoryModal();
        return showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
      }
      if (!resp.ok) throw new Error('Falha ao buscar histórico geral');
      const data = await resp.json();
      const items = Array.isArray(data.history) ? data.history : [];
      if (!items.length) {
        listEl.innerHTML = '<li class="history-item">Nenhuma alteração manual registrada ainda.</li>';
        if (countEl) countEl.textContent = '0 alterações manuais registradas';
        return;
      }
      listEl.innerHTML = formatHistoryItemsHtml(items, true);
      if (countEl) countEl.textContent = `Exibindo os últimos ${items.length} registro(s) de alteração`;
    } catch (err) {
      listEl.innerHTML = '<li class="history-item">Não foi possível carregar o registro de alterações.</li>';
      if (countEl) countEl.textContent = 'Erro de conexão';
    }
  }

  function closeGlobalHistoryModal() {
    const modal = document.getElementById('history-modal');
    if (modal) modal.classList.remove('is-open');
  }

  // ==================== API & SINCRONIZAÇÃO CONTÍNUA ====================
  async function loadContracts(silent) {
    if (!silent) updateSyncBadge('syncing', 'Sincronizando…');
    try {
      const resp = await fetch(`${API_URL}?_=${Date.now()}`, { cache: 'no-store' });
      if (resp.status === 401) {
        showAuthScreen(false, 'Sua sessão expirou. Faça login para continuar.');
        return;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!Array.isArray(data.contracts)) throw new Error('Resposta inválida da API');

      state.contracts = data.contracts;
      state.lastUpdated = data.last_updated || new Date().toISOString();
      state.version = data.version || null;
      state.storage = data.storage || 'sql';
      state.apiAvailable = true;
      state.loading = false;

      const warn = document.getElementById('env-warning');
      if (warn) warn.classList.remove('is-visible');

      populateFilterOptions();
      updateDashboard();
      updateSyncBadge('ok', `Sincronizado (${state.storage})`);
    } catch (err) {
      state.apiAvailable = false;
      state.loading = false;
      updateSyncBadge('error', 'Sem conexão com a API');
      const warn = document.getElementById('env-warning');
      if (warn) warn.classList.add('is-visible');
      updateDashboard();
    }
  }

  async function checkForRemoteUpdates() {
    if (document.hidden || !state.apiAvailable || !state.user) return;
    try {
      const resp = await fetch(`${API_URL}?meta=1&_=${Date.now()}`, { cache: 'no-store' });
      if (resp.status === 401) {
        showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
        return;
      }
      if (!resp.ok) return;
      const meta = await resp.json();
      if (state.user && state.user.role === 'admin' && typeof meta.pending_users_count === 'number') {
        updatePendingUsersBadge(meta.pending_users_count);
      }
      if (meta.version && state.version && meta.version !== state.version) {
        await loadContracts(true);
        showToast('Base atualizada automaticamente com alterações recentes.', false);
      }
    } catch (e) {
      // ignora falha transitória no polling
    }
  }

  // ==================== MODAL DE CONTRATO + UPLOAD PDF ====================
  function updateAlertPreview() {
    const preview = document.getElementById('form-alert-preview');
    const isIndet = document.getElementById('f-indet').checked;
    const termIso = document.getElementById('f-termino-date').value;
    const denunciaStr = document.getElementById('f-denuncia').value.trim();
    if (!preview) return;

    if (isIndet) {
      preview.innerHTML = '<strong>Vigência Indeterminada:</strong> sem data-limite de denúncia ou vencimento.';
      return;
    }
    if (!termIso) {
      preview.innerHTML = 'Selecione a <strong>Data Término</strong> e o <strong>Prazo de Denúncia</strong> para calcular as datas.';
      return;
    }
    const termDate = parseIsoDate(termIso);
    const denDias = parseDenunciaDias(denunciaStr);
    const limDenuncia = subtractDays(termDate, denDias);
    const avaliar = subtractDays(limDenuncia, ALERT_WINDOW_DAYS);
    preview.innerHTML = `<strong>Limite Denúncia (${denDias}d):</strong> ${formatBrDate(limDenuncia)}<br><strong>Avaliar Continuidade (-30d):</strong> ${formatBrDate(avaliar)} <span class="sub-meta" style="display:inline;">(${denDias + ALERT_WINDOW_DAYS}d antes do término)</span>`;
  }

  function syncInicioFieldVisibility() {
    const noDate = document.getElementById('f-inicio-no-date').checked;
    document.getElementById('f-inicio-date').style.display = noDate ? 'none' : 'block';
    document.getElementById('f-inicio-text').style.display = noDate ? 'block' : 'none';
  }

  function resetFormFields(data, isExisting) {
    const d = data || {};
    document.getElementById('f-fornecedor').value = d.fornecedor || '';
    document.getElementById('f-cod').value = d.cod || '--';
    document.getElementById('f-cnpj').value = d.cnpj || '--';
    document.getElementById('f-status').value = d.status || 'ATIVO';
    document.getElementById('f-objeto').value = d.objeto || '';
    document.getElementById('f-cc').value = d.cc || '';
    document.getElementById('f-tipo').value = d.tipo || 'FIXA';
    document.getElementById('f-plano').value = d.plano || '';
    document.getElementById('f-mensal').value = d.mensal !== undefined && d.mensal !== null ? String(d.mensal) : '0';
    document.getElementById('f-anual').value = d.anual !== undefined && d.anual !== null ? String(d.anual) : '';
    document.getElementById('f-anual-obs').value = d.anualObs || '';

    const inicioRaw = d.inicio || formatBrDate(new Date());
    const inicioIso = brToIsoDate(inicioRaw);
    const inicioIsText = !inicioIso;
    document.getElementById('f-inicio-no-date').checked = inicioIsText;
    document.getElementById('f-inicio-date').value = inicioIso || getTodayIso();
    document.getElementById('f-inicio-text').value = inicioIsText ? inicioRaw : 'SEM CONTRATO';
    syncInicioFieldVisibility();

    const isIndet = String(d.termino || '').toUpperCase() === 'INDETERMINADO';
    document.getElementById('f-indet').checked = isIndet;
    document.getElementById('f-termino-date').value = isIndet ? '' : brToIsoDate(d.termino || '');
    document.getElementById('f-termino-date').disabled = isIndet;

    document.getElementById('f-denuncia').value = d.denuncia || '30 DIAS';
    document.getElementById('f-observacoes').value = d.observacoes || '';

    const fileInput = document.getElementById('f-pdf-file');
    if (fileInput) fileInput.value = '';
    const docTypeSel = document.getElementById('f-pdf-doc-type');
    if (docTypeSel) docTypeSel.value = (isExisting && d.has_pdf) ? 'Termo Aditivo' : 'Contrato Original';

    const listEl = document.getElementById('f-pdf-list');
    if (listEl) {
      const files = (isExisting && Array.isArray(d.files)) ? d.files : [];
      if (files.length) {
        listEl.style.display = 'flex';
        listEl.innerHTML = files.map(function (f) {
          return `<div class="pdf-current-bar">
            <div>
              <strong>${escapeHtml(f.doc_type)}:</strong> <span class="mono">${escapeHtml(f.file_name)}</span>
            </div>
            <div class="pdf-actions-inline">
              <a class="btn btn-secondary btn-sm" href="${getPdfFileUrl(f.id, false)}" target="_blank" rel="noopener">Abrir</a>
              <a class="btn btn-excel btn-sm" href="${getPdfFileUrl(f.id, true)}">Baixar</a>
              <label class="checkbox-row" style="margin: 0 0 0 6px;">
                <input type="checkbox" class="f-remove-file-cb" value="${f.id}">
                <span>Remover</span>
              </label>
            </div>
          </div>`;
        }).join('');
      } else {
        listEl.style.display = 'none';
        listEl.innerHTML = '';
      }
    }

    document.getElementById('form-error').textContent = '';
    updateAlertPreview();
  }

  function openNewModal() {
    state.editingId = null;
    document.getElementById('modal-title').textContent = 'Novo Contrato';
    document.getElementById('btn-save-contract').textContent = 'Salvar Novo Contrato';
    resetFormFields({}, false);
    document.getElementById('contract-modal').classList.add('is-open');
    document.getElementById('f-fornecedor').focus();
  }

  function openEditModal(id) {
    const c = state.contracts.find(function (item) { return item.id === id; });
    if (!c) return;
    state.editingId = id;
    document.getElementById('modal-title').textContent = `Editar Contrato #${id}`;
    document.getElementById('btn-save-contract').textContent = 'Salvar Alterações';
    resetFormFields(c, true);
    document.getElementById('contract-modal').classList.add('is-open');
    document.getElementById('f-fornecedor').focus();
  }

  function openDuplicateModal(id) {
    const c = state.contracts.find(function (item) { return item.id === id; });
    if (!c) return;
    state.editingId = null;
    document.getElementById('modal-title').textContent = 'Duplicar Contrato (Novo Registro)';
    document.getElementById('btn-save-contract').textContent = 'Criar Cópia';
    resetFormFields(c, false);
    document.getElementById('contract-modal').classList.add('is-open');
  }

  function closeModal() {
    document.getElementById('contract-modal').classList.remove('is-open');
  }

  async function saveContract(event) {
    event.preventDefault();
    const errEl = document.getElementById('form-error');
    const saveBtn = document.getElementById('btn-save-contract');
    errEl.textContent = '';

    const inicioNoDate = document.getElementById('f-inicio-no-date').checked;
    const inicioVal = inicioNoDate
      ? (document.getElementById('f-inicio-text').value.trim() || 'Não informado')
      : (isoToBrDate(document.getElementById('f-inicio-date').value) || 'Não informado');

    const isIndet = document.getElementById('f-indet').checked;
    const terminoIso = document.getElementById('f-termino-date').value;
    const terminoRaw = isIndet ? 'INDETERMINADO' : isoToBrDate(terminoIso);

    if (!isIndet && !terminoRaw) {
      errEl.textContent = 'Selecione a Data Término ou marque "Vigência Indeterminada".';
      return;
    }

    const fornecedor = document.getElementById('f-fornecedor').value.trim();
    const objeto = document.getElementById('f-objeto').value.trim();
    const cc = document.getElementById('f-cc').value.trim();
    if (!fornecedor || !objeto || !cc) {
      errEl.textContent = 'Preencha Fornecedor, Objeto do Contrato e Centro de Custo.';
      return;
    }

    const fileInput = document.getElementById('f-pdf-file');
    const selectedFiles = fileInput && fileInput.files ? Array.from(fileInput.files) : [];
    for (let i = 0; i < selectedFiles.length; i++) {
      const f = selectedFiles[i];
      if (!f.name.toLowerCase().endsWith('.pdf')) {
        errEl.textContent = `Apenas arquivos PDF são permitidos (${f.name}).`;
        return;
      }
      if (f.size > 20 * 1024 * 1024) {
        errEl.textContent = `O arquivo ${f.name} ultrapassa o limite de 20 MB.`;
        return;
      }
    }

    const isEdit = state.editingId !== null;
    const formData = new FormData();
    if (isEdit) {
      formData.append('_method', 'PUT');
      formData.append('id', String(state.editingId));
    }
    formData.append('fornecedor', fornecedor);
    formData.append('cod', document.getElementById('f-cod').value.trim() || '--');
    formData.append('cnpj', document.getElementById('f-cnpj').value.trim() || '--');
    formData.append('status', document.getElementById('f-status').value.trim() || 'ATIVO');
    formData.append('objeto', objeto);
    formData.append('cc', cc);
    formData.append('tipo', document.getElementById('f-tipo').value.trim() || 'FIXA');
    formData.append('plano', document.getElementById('f-plano').value.trim() || 'Não informado');
    formData.append('mensal', document.getElementById('f-mensal').value === '' ? '0' : document.getElementById('f-mensal').value);
    formData.append('anual', document.getElementById('f-anual').value);
    formData.append('anualObs', document.getElementById('f-anual-obs').value.trim());
    formData.append('inicio', inicioVal);
    formData.append('termino', terminoRaw || 'INDETERMINADO');
    formData.append('denuncia', document.getElementById('f-denuncia').value.trim() || '-');
    formData.append('observacoes', document.getElementById('f-observacoes').value.trim());
    formData.append('pdf_doc_type', (document.getElementById('f-pdf-doc-type') || {}).value || 'Contrato Original');

    const removeIds = Array.from(document.querySelectorAll('.f-remove-file-cb:checked')).map(function (cb) {
      return cb.value;
    });
    if (removeIds.length) {
      formData.append('remove_file_ids', removeIds.join(','));
    }
    selectedFiles.forEach(function (f) {
      formData.append('pdf_files[]', f);
    });

    saveBtn.disabled = true;
    updateSyncBadge('syncing', 'Salvando…');

    try {
      const url = isEdit ? `${API_URL}?id=${encodeURIComponent(state.editingId)}` : API_URL;
      const resp = await fetch(url, { method: 'POST', body: formData });
      if (resp.status === 401) {
        closeModal();
        showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
        return;
      }
      const result = await resp.json();
      if (!resp.ok) throw new Error(result.error || 'Não foi possível salvar.');

      if (isEdit) {
        const idx = state.contracts.findIndex(function (c) { return c.id === state.editingId; });
        if (idx !== -1) state.contracts[idx] = result.contract;
        showToast('Contrato atualizado e salvo com sucesso!', false);
      } else {
        state.contracts.push(result.contract);
        state.selectedId = result.contract.id;
        showToast('Novo contrato inserido e salvo com sucesso!', false);
      }

      state.lastUpdated = result.last_updated || new Date().toISOString();
      state.version = result.version || state.version;

      closeModal();
      populateFilterOptions();
      updateDashboard();
      if (state.selectedId) loadContractHistory(state.selectedId);
      updateSyncBadge('ok', `Sincronizado (${state.storage})`);
    } catch (err) {
      errEl.textContent = err.message || 'Erro ao salvar no servidor.';
      updateSyncBadge('error', 'Erro ao salvar');
      showToast(err.message || 'Erro ao salvar.', true);
    } finally {
      saveBtn.disabled = false;
    }
  }

  async function toggleContractActive(id) {
    const c = state.contracts.find(function (item) { return item.id === id; });
    if (!c) return;
    const currentlyInactive = isContractInactive(c.status);

    let nextStatus = 'ATIVO';
    let nextObs = c.observacoes || '';

    if (!currentlyInactive) {
      const motivo = window.prompt(
        `Inativar o contrato #${id} (${c.fornecedor})?\n\nEle será mantido nas estatísticas como "Inativos / Finalizados" e no histórico de auditoria.\n\nSe quiser, digite o motivo da finalização (opcional):`,
        ''
      );
      if (motivo === null) return;
      nextStatus = 'INATIVO';
      if (motivo.trim()) {
        const tag = `[Inativado em ${formatBrDate(new Date())}: ${motivo.trim()}]`;
        nextObs = nextObs ? `${nextObs}\n${tag}` : tag;
      }
    } else {
      const ok = window.confirm(`Deseja reativar o contrato #${id} (${c.fornecedor}) para o status ATIVO?`);
      if (!ok) return;
      nextStatus = 'ATIVO';
    }

    updateSyncBadge('syncing', currentlyInactive ? 'Reativando…' : 'Inativando…');
    try {
      const payload = {
        _method: 'PUT',
        id: c.id,
        status: nextStatus,
        fornecedor: c.fornecedor,
        cod: c.cod,
        cnpj: c.cnpj,
        objeto: c.objeto,
        cc: c.cc,
        tipo: c.tipo,
        plano: c.plano,
        mensal: c.mensal,
        anual: c.anual,
        anualObs: c.anualObs,
        inicio: c.inicio,
        termino: c.termino,
        denuncia: c.denuncia,
        observacoes: nextObs
      };
      const resp = await fetch(`${API_URL}?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (resp.status === 401) {
        showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
        return;
      }
      const result = await resp.json();
      if (!resp.ok) throw new Error(result.error || 'Erro ao alterar status do contrato.');

      const idx = state.contracts.findIndex(function (item) { return item.id === id; });
      if (idx !== -1) state.contracts[idx] = result.contract;
      state.lastUpdated = result.last_updated || new Date().toISOString();
      state.version = result.version || state.version;

      populateFilterOptions();
      updateDashboard();
      if (state.selectedId === id) loadContractHistory(id);
      updateSyncBadge('ok', `Sincronizado (${state.storage})`);
      showToast(currentlyInactive ? `Contrato #${id} reativado!` : `Contrato #${id} marcado como INATIVO e mantido nas estatísticas.`, false);
    } catch (err) {
      updateSyncBadge('error', 'Erro ao salvar');
      showToast(err.message || 'Não foi possível atualizar o contrato.', true);
    }
  }

  async function confirmDelete(id) {
    const c = state.contracts.find(function (item) { return item.id === id; });
    if (!c) return;
    const ok = window.confirm(`Deseja realmente excluir o contrato #${id}?\n\nFornecedor: ${c.fornecedor}\nObjeto: ${c.objeto}\n\n(Dica: se preferir manter no histórico ativo, edite o status para ENCERRADO.)`);
    if (!ok) return;

    updateSyncBadge('syncing', 'Excluindo…');
    try {
      const resp = await fetch(`${API_URL}?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _method: 'DELETE', id: id })
      });
      if (resp.status === 401) {
        showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
        return;
      }
      const result = await resp.json();
      if (!resp.ok) throw new Error(result.error || 'Erro ao excluir.');

      state.contracts = state.contracts.filter(function (item) { return item.id !== id; });
      if (state.selectedId === id) closeDetailPanel();
      state.lastUpdated = result.last_updated || new Date().toISOString();
      state.version = result.version || state.version;

      populateFilterOptions();
      updateDashboard();
      updateSyncBadge('ok', `Sincronizado (${state.storage})`);
      showToast(`Contrato #${id} excluído da carteira.`, false);
    } catch (err) {
      updateSyncBadge('error', 'Erro ao excluir');
      showToast(err.message || 'Não foi possível excluir.', true);
    }
  }

  // ==================== FICHA DE RESUMO CONTRATUAL (V2.0) & CONFIG IA ====================
  function formatInlineMarkdown(raw) {
    let s = escapeHtml(raw);
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/INFORMAÇÃO NÃO LOCALIZADA/g, '<span class="tag-missing">INFORMAÇÃO NÃO LOCALIZADA</span>');
    s = s.replace(/NECESSITA DE CONFIRMAÇÃO/g, '<span class="tag-confirm">NECESSITA DE CONFIRMAÇÃO</span>');
    s = s.replace(/(Fonte:[^<\n]+)/g, '<span class="tag-source">$1</span>');
    return s;
  }

  function renderMarkdownSafe(mdText) {
    const lines = String(mdText || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // Divisor horizontal
      if (/^[-*_]{3,}$/.test(trimmed)) {
        out.push('<hr>');
        i++;
        continue;
      }

      // Headings
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        const lvl = Math.min(3, hMatch[1].length);
        out.push(`<h${lvl}>${formatInlineMarkdown(hMatch[2])}</h${lvl}>`);
        i++;
        continue;
      }

      // Tabela Markdown
      if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())) {
        const parseRow = function (r) {
          return r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) { return c.trim(); });
        };
        const headers = parseRow(trimmed);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim().includes('|')) {
          bodyRows.push(parseRow(lines[i]));
          i++;
        }
        out.push(
          '<table><thead><tr>'
          + headers.map(function (h) { return `<th>${formatInlineMarkdown(h)}</th>`; }).join('')
          + '</tr></thead><tbody>'
          + bodyRows.map(function (r) {
            return '<tr>' + r.map(function (c) { return `<td>${formatInlineMarkdown(c)}</td>`; }).join('') + '</tr>';
          }).join('')
          + '</tbody></table>'
        );
        continue;
      }

      // Lista não ordenada
      if (/^[-*•]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^[-*•]\s+/, ''));
          i++;
        }
        out.push('<ul>' + items.map(function (it) { return `<li>${formatInlineMarkdown(it)}</li>`; }).join('') + '</ul>');
        continue;
      }

      // Lista ordenada
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
          i++;
        }
        out.push('<ol>' + items.map(function (it) { return `<li>${formatInlineMarkdown(it)}</li>`; }).join('') + '</ol>');
        continue;
      }

      // Parágrafo normal (agrupa linhas contínuas)
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4})\s+/.test(lines[i].trim()) &&
        !/^[-*•]\s+/.test(lines[i].trim()) &&
        !/^\d+\.\s+/.test(lines[i].trim()) &&
        !/^[-*_]{3,}$/.test(lines[i].trim())
      ) {
        para.push(lines[i].trim());
        i++;
      }
      out.push(`<p>${formatInlineMarkdown(para.join(' '))}</p>`);
    }

    return out.join('\n');
  }

  function renderSummaryModalView() {
    const s = state.summaryState;
    const titleEl = document.getElementById('summary-modal-title');
    const chipsEl = document.getElementById('summary-meta-chips');
    const bodyEl = document.getElementById('summary-body');
    const footerActions = document.getElementById('summary-footer-actions');
    const genBtn = document.getElementById('btn-generate-summary');
    const genLabel = document.getElementById('btn-generate-summary-label');
    const printBtn = document.getElementById('btn-print-summary');
    const copyBtn = document.getElementById('btn-copy-summary');

    if (titleEl) titleEl.textContent = `Ficha de Resumo Contratual — ${s.fornecedor} (#${s.contractId})`;

    if (chipsEl) {
      const pdfCount = s.files ? s.files.length : 0;
      const pdfChip = pdfCount > 0
        ? `<span class="badge badge-vigente">${pdfCount} PDF(s) anexado(s)</span>`
        : '<span class="badge badge-alerta">Sem PDF anexado</span>';
      const metaInfo = s.summaryMd
        ? `<span>Gerado por <strong>${escapeHtml(s.generatedBy || 'Sistema')}</strong> em <span class="mono">${escapeHtml(formatTimestamp(s.generatedAt))}</span> · Motor: <strong>${escapeHtml((s.provider || 'manual').toUpperCase())}${s.model ? ' (' + escapeHtml(s.model) + ')' : ''}</strong></span>`
        : (s.aiReady
          ? `<span>Motor IA pronto: <strong>${escapeHtml(s.activeProvider.toUpperCase())}</strong> (${escapeHtml(s.activeModel)})</span>`
          : '<span>Motor IA não configurado (disponível modo manual ou configure em "Configurar IA")</span>');
      chipsEl.innerHTML = `${pdfChip} ${metaInfo}`;
    }

    if (genBtn && genLabel) {
      genBtn.disabled = s.generating;
      genLabel.textContent = s.generating
        ? 'Analisando PDFs…'
        : (s.summaryMd ? 'Regenerar com IA' : 'Gerar Resumo com IA');
    }
    if (printBtn) printBtn.disabled = !s.summaryMd || s.generating;
    if (copyBtn) copyBtn.disabled = !s.summaryMd || s.generating;

    if (!bodyEl) return;

    if (s.generating) {
      bodyEl.innerHTML = `
        <div class="summary-generating">
          <strong>Lendo integralmente ${s.files.length} documento(s) PDF com o Agente de Análise Contratual (v2.0)…</strong>
          <span>Aplicando as 13 seções padronizadas, conferência cruzada de cláusulas/páginas e identificação de riscos e datas críticas. Isso pode levar de 15 a 45 segundos conforme o tamanho do contrato.</span>
          <div class="skeleton-line" style="width: 75%; margin-top: 8px;"></div>
          <div class="skeleton-line" style="width: 100%;"></div>
          <div class="skeleton-line" style="width: 88%;"></div>
        </div>`;
      if (footerActions) {
        footerActions.innerHTML = '<button type="button" class="btn btn-secondary btn-sm" disabled>Aguarde…</button>';
      }
      return;
    }

    if (s.editing) {
      bodyEl.innerHTML = `
        <div class="summary-editor-wrap">
          <span class="label">Editor da Ficha de Resumo Contratual (Markdown)</span>
          <textarea id="summary-editor-textarea" class="obj-textarea summary-editor-textarea" placeholder="Cole ou edite aqui a Ficha de Resumo Contratual (suporta títulos ##, tabelas Markdown, listas e negrito)...">${escapeHtml(s.summaryMd)}</textarea>
        </div>`;
      if (footerActions) {
        footerActions.innerHTML = `
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.toggleSummaryEdit()">Cancelar edição</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="window.ObjApp.saveManualSummary()">Salvar Ficha no Banco</button>`;
      }
      return;
    }

    if (footerActions) {
      footerActions.innerHTML = '<button type="button" class="btn btn-secondary btn-sm" onclick="window.ObjApp.closeSummaryModal()">Fechar</button>';
    }

    if (!s.summaryMd) {
      const filesListHtml = s.files && s.files.length
        ? `<div style="text-align:left; max-width: 560px; width: 100%;"><span class="label">PDFs prontos para leitura integral:</span><ul style="margin:6px 0 0; padding-left: 18px; font-size: 12.5px;">${s.files.map(function (f) { return `<li><strong>${escapeHtml(f.doc_type)}:</strong> ${escapeHtml(f.file_name)}</li>`; }).join('')}</ul></div>`
        : '<p style="margin:0; font-size:13px; color:var(--status-warning-ink);">Este contrato ainda não possui PDF anexado. Clique em <strong>Editar contrato</strong> para anexar o PDF original (e eventuais aditivos) e depois gerar o resumo automático.</p>';

      bodyEl.innerHTML = `
        <div class="summary-empty-card">
          <i data-lucide="file-text" width="34" height="34" style="color: var(--obj-blue);"></i>
          <h3 style="margin: 0; color: var(--obj-dark);">Nenhuma Ficha de Resumo gerada para este contrato</h3>
          <p style="margin: 0; max-width: 58ch; font-size: 13px; color: var(--ink-secondary);">
            Gere a <strong>Ficha de Resumo Contratual (Versão 2.0 | Governança Administrativa)</strong> automaticamente a partir dos PDFs anexados ou insira/cole manualmente.
          </p>
          ${filesListHtml}
          <div style="display:flex; flex-wrap:wrap; gap:10px; margin-top:6px;">
            <button type="button" class="btn btn-primary" onclick="window.ObjApp.generateAiSummary()" ${(!s.files || !s.files.length) ? 'disabled' : ''}>Gerar Ficha com IA</button>
            <button type="button" class="btn btn-secondary" onclick="window.ObjApp.toggleSummaryEdit()">Inserir / Colar Ficha Manualmente</button>
          </div>
        </div>`;
    } else {
      bodyEl.innerHTML = `<article class="summary-rendered">${renderMarkdownSafe(s.summaryMd)}</article>`;
    }

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  async function openSummaryModal(contractId) {
    const modal = document.getElementById('summary-modal');
    const errEl = document.getElementById('summary-error');
    if (!modal) return;
    if (errEl) errEl.textContent = '';

    state.summaryState = {
      contractId: contractId,
      fornecedor: 'Carregando…',
      summaryMd: '',
      provider: '',
      model: '',
      generatedBy: '',
      generatedAt: '',
      files: [],
      aiReady: false,
      activeProvider: 'gemini',
      activeModel: '',
      editing: false,
      generating: false
    };
    modal.classList.add('is-open');
    document.getElementById('summary-body').innerHTML = '<div class="skeleton-box"><div class="skeleton-line" style="width:45%"></div><div class="skeleton-line" style="width:100%"></div><div class="skeleton-line" style="width:90%"></div></div>';

    try {
      const resp = await fetch(`${API_URL}?summary=1&id=${encodeURIComponent(contractId)}&_=${Date.now()}`, { cache: 'no-store' });
      if (resp.status === 401) {
        closeSummaryModal();
        return showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
      }
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao carregar ficha de resumo.');

      state.summaryState.fornecedor = data.fornecedor || '';
      state.summaryState.summaryMd = data.summary_md || '';
      state.summaryState.provider = data.provider || '';
      state.summaryState.model = data.model || '';
      state.summaryState.generatedBy = data.generated_by || '';
      state.summaryState.generatedAt = data.generated_at || '';
      state.summaryState.files = Array.isArray(data.files) ? data.files : [];
      state.summaryState.aiReady = Boolean(data.ai_ready);
      state.summaryState.activeProvider = data.active_provider || 'gemini';
      state.summaryState.activeModel = data.active_model || '';
      renderSummaryModalView();
    } catch (err) {
      if (errEl) errEl.textContent = err.message;
      document.getElementById('summary-body').innerHTML = `<div class="summary-empty-card"><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function closeSummaryModal() {
    const modal = document.getElementById('summary-modal');
    if (modal) modal.classList.remove('is-open');
  }

  function toggleSummaryEdit() {
    state.summaryState.editing = !state.summaryState.editing;
    document.getElementById('summary-error').textContent = '';
    renderSummaryModalView();
  }

  async function saveManualSummary() {
    const ta = document.getElementById('summary-editor-textarea');
    const errEl = document.getElementById('summary-error');
    if (!ta) return;
    errEl.textContent = '';

    const md = ta.value.trim();
    try {
      const resp = await fetch(`${API_URL}?summary=1&id=${encodeURIComponent(state.summaryState.contractId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'manual', summary_md: md })
      });
      if (resp.status === 401) {
        closeSummaryModal();
        return showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
      }
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao salvar ficha.');

      state.summaryState.summaryMd = data.summary_md || '';
      state.summaryState.provider = data.provider || '';
      state.summaryState.model = data.model || '';
      state.summaryState.generatedBy = data.generated_by || '';
      state.summaryState.generatedAt = data.generated_at || '';
      state.summaryState.editing = false;

      const cObj = state.contracts.find(function (c) { return c.id === state.summaryState.contractId; });
      if (cObj) {
        cObj.has_summary = Boolean(state.summaryState.summaryMd);
        cObj.summary_generated_by = state.summaryState.generatedBy;
        cObj.summary_generated_at = state.summaryState.generatedAt;
        cObj.updated_by = state.summaryState.generatedBy;
        cObj.updated_at = data.last_updated || cObj.updated_at;
      }
      state.lastUpdated = data.last_updated || state.lastUpdated;
      state.version = data.version || state.version;

      renderSummaryModalView();
      updateDashboard();
      showToast('Ficha de Resumo Contratual salva no banco!', false);
    } catch (err) {
      errEl.textContent = err.message;
    }
  }

  async function generateAiSummary() {
    const s = state.summaryState;
    const errEl = document.getElementById('summary-error');
    errEl.textContent = '';

    if (!s.files || !s.files.length) {
      errEl.textContent = 'Anexe pelo menos 1 arquivo PDF ao contrato (via "Editar contrato") antes de gerar o resumo com IA.';
      return;
    }
    if (s.summaryMd) {
      const ok = window.confirm('Já existe uma Ficha de Resumo salva para este contrato. Deseja gerar uma nova leitura dos PDFs com IA e substituir a atual?');
      if (!ok) return;
    }

    s.editing = false;
    s.generating = true;
    renderSummaryModalView();

    try {
      const resp = await fetch(`${API_URL}?summary=1&id=${encodeURIComponent(s.contractId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'generate' })
      });
      if (resp.status === 401) {
        s.generating = false;
        closeSummaryModal();
        return showAuthScreen(false, 'Sua sessão expirou. Faça login novamente.');
      }
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao gerar resumo com IA.');

      s.summaryMd = data.summary_md || '';
      s.provider = data.provider || '';
      s.model = data.model || '';
      s.generatedBy = data.generated_by || '';
      s.generatedAt = data.generated_at || '';
      s.generating = false;

      const cObj = state.contracts.find(function (c) { return c.id === s.contractId; });
      if (cObj) {
        cObj.has_summary = true;
        cObj.summary_provider = s.provider;
        cObj.summary_model = s.model;
        cObj.summary_generated_by = s.generatedBy;
        cObj.summary_generated_at = s.generatedAt;
        cObj.updated_by = s.generatedBy;
        cObj.updated_at = data.last_updated || cObj.updated_at;
      }
      state.lastUpdated = data.last_updated || state.lastUpdated;
      state.version = data.version || state.version;

      renderSummaryModalView();
      updateDashboard();
      if (state.selectedId === s.contractId) loadContractHistory(s.contractId);
      showToast('Ficha de Resumo Contratual gerada e salva com sucesso!', false);
    } catch (err) {
      s.generating = false;
      errEl.textContent = err.message;
      renderSummaryModalView();
    }
  }

  function copySummaryText() {
    const md = state.summaryState.summaryMd || '';
    if (!md) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(md).then(function () {
        showToast('Ficha de Resumo copiada para a área de transferência!', false);
      });
    }
  }

  function printSummary() {
    const s = state.summaryState;
    if (!s.summaryMd) return;
    const win = window.open('', '_blank', 'width=960,height=780');
    if (!win) {
      showToast('Permita pop-ups no navegador para abrir a versão de impressão/PDF.', true);
      return;
    }
    const logoUrl = new URL('assets/logo-objetiva.jpg', window.location.href).href;
    const htmlContent = renderMarkdownSafe(s.summaryMd);
    win.document.write(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Ficha de Resumo Contratual — ${escapeHtml(s.fornecedor)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    body { font-family: 'Poppins', Arial, sans-serif; color: #000928; margin: 28px; font-size: 12.5px; line-height: 1.55; }
    .doc-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid #0E2E9B; padding-bottom: 12px; margin-bottom: 18px; }
    .doc-header img { width: 170px; height: auto; }
    .doc-meta { text-align: right; font-size: 11px; color: #3B4664; }
    h1 { font-size: 18px; color: #000928; margin: 0 0 10px; }
    h2 { font-size: 14.5px; color: #0E2E9B; border-bottom: 1px solid #D6DDF2; padding-bottom: 3px; margin: 18px 0 8px; }
    h3 { font-size: 13px; background: #F2F5FF; border-left: 4px solid #0E2E9B; padding: 5px 10px; margin: 14px 0 8px; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0 14px; font-size: 11.5px; }
    th { background: #000928; color: #fff; padding: 6px 8px; text-align: left; border: 1px solid #000928; }
    td { padding: 6px 8px; border: 1px solid #D6DDF2; vertical-align: top; }
    .tag-missing { background: #FEE4E2; color: #7A140D; font-weight: 700; padding: 1px 5px; border-radius: 4px; font-size: 10.5px; }
    .tag-confirm { background: #FFF1D6; color: #5C2D00; font-weight: 700; padding: 1px 5px; border-radius: 4px; font-size: 10.5px; }
    .tag-source { background: #E5ECFF; color: #0E2E9B; font-weight: 600; padding: 1px 5px; border-radius: 4px; font-size: 10.5px; }
    @media print { body { margin: 14mm; } .no-print { display: none; } }
  </style>
</head>
<body>
  <div class="doc-header">
    <img src="${escapeHtml(logoUrl)}" alt="Objetiva Atacadista">
    <div class="doc-meta">
      <div><strong>FICHA DE RESUMO CONTRATUAL · GOVERNANÇA ADMINISTRATIVA</strong></div>
      <div>Contrato #${escapeHtml(s.contractId)} — ${escapeHtml(s.fornecedor)}</div>
      <div>Gerado por ${escapeHtml(s.generatedBy || 'Sistema')} em ${escapeHtml(formatTimestamp(s.generatedAt))} (${escapeHtml((s.provider || 'manual').toUpperCase())})</div>
    </div>
  </div>
  ${htmlContent}
  <div class="no-print" style="margin-top:24px; text-align:right;">
    <button onclick="window.print()" style="background:#0E2E9B;color:#fff;border:0;padding:10px 18px;border-radius:6px;font-weight:600;cursor:pointer;">Imprimir / Salvar como PDF</button>
  </div>
</body>
</html>`);
    win.document.close();
  }

  async function openAiConfigModal() {
    const modal = document.getElementById('ai-config-modal');
    const errEl = document.getElementById('ai-config-error');
    if (!modal) return;
    errEl.textContent = '';
    modal.classList.add('is-open');

    try {
      const resp = await fetch(`${API_URL}?ai_config=1&_=${Date.now()}`, { cache: 'no-store' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao carregar configuração de IA.');

      document.getElementById('ai-provider-select').value = data.active_provider || 'gemini';

      const intel = data.intelligence || {};
      const verSel = document.getElementById('ai-prompt-version-select');
      const verBadge = document.getElementById('ai-prompt-version-badge');
      const verLog = document.getElementById('ai-prompt-version-changelog');
      if (verSel && Array.isArray(intel.versions) && intel.versions.length) {
        verSel.innerHTML = intel.versions.map(function (v) {
          return `<option value="${escapeHtml(v.version)}">${escapeHtml(v.label)} (${escapeHtml(v.released_at)})</option>`;
        }).join('');
        verSel.value = intel.active_version || intel.versions[0].version;
        const updateChangelog = function () {
          const picked = intel.versions.find(function (v) { return v.version === verSel.value; });
          if (verBadge) verBadge.textContent = `v${verSel.value} ${picked && picked.has_reference_template ? '· Modelo-Padrão Ouro' : '· Base'}`;
          if (verLog) verLog.textContent = (picked && picked.changelog) ? picked.changelog : 'Configuração versionada permanente em data/intelligence/.';
        };
        verSel.onchange = updateChangelog;
        updateChangelog();
      }

      ['gemini', 'claude', 'openai'].forEach(function (p) {
        const info = (data.providers && data.providers[p]) || {};
        document.getElementById(`ai-key-${p}`).value = '';
        document.getElementById(`ai-model-${p}`).value = info.model || '';
        const stEl = document.getElementById(`ai-status-${p}`);
        if (stEl) {
          if (info.configured) {
            const origem = info.source === 'env' ? 'Variável do Servidor' : 'Salva no Banco';
            stEl.innerHTML = `<span class="badge badge-vigente">Configurada (${origem}: ${escapeHtml(info.masked)})</span>`;
          } else {
            stEl.innerHTML = '<span class="badge badge-status-closed">Não configurada</span>';
          }
        }
      });
    } catch (err) {
      errEl.textContent = err.message;
    }
  }

  function closeAiConfigModal() {
    const modal = document.getElementById('ai-config-modal');
    if (modal) modal.classList.remove('is-open');
  }

  async function handleSaveAiConfig(event) {
    event.preventDefault();
    const errEl = document.getElementById('ai-config-error');
    const btn = document.getElementById('btn-save-ai-config');
    errEl.textContent = '';

    const payload = {
      provider: document.getElementById('ai-provider-select').value,
      prompt_version: (document.getElementById('ai-prompt-version-select') || {}).value || '',
      key_gemini: document.getElementById('ai-key-gemini').value.trim(),
      model_gemini: document.getElementById('ai-model-gemini').value.trim(),
      key_claude: document.getElementById('ai-key-claude').value.trim(),
      model_claude: document.getElementById('ai-model-claude').value.trim(),
      key_openai: document.getElementById('ai-key-openai').value.trim(),
      model_openai: document.getElementById('ai-model-openai').value.trim()
    };

    btn.disabled = true;
    try {
      const resp = await fetch(`${API_URL}?ai_config=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Erro ao salvar configuração.');
      closeAiConfigModal();
      const pVerTxt = (data.intelligence && data.intelligence.active_version) ? ` · Inteligência v${data.intelligence.active_version}` : '';
      showToast(`Configuração de IA salva! Motor ativo: ${data.active_provider.toUpperCase()} (${data.active_model})${pVerTxt}.`, false);
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // ==================== EXPORTAÇÃO EXCEL (.xlsx) E CSV ====================
  function exportFilteredExcel() {
    const allEnriched = getEnrichedContracts();
    const filtered = getFilteredContracts(allEnriched);
    const filenameBase = `contratos-objetiva-${state.refDateStr}`;

    if (window.XLSX) {
      const rows = filtered.map(function (c) {
        return {
          'ID': c.id,
          'Situação Alerta': c.alertLabel,
          'Detalhe do Prazo': c.alertSub,
          'Status': c.status,
          'Fornecedor': c.fornecedor,
          'Código': c.cod,
          'CNPJ / CPF': c.cnpj,
          'Objeto do Contrato': c.objeto,
          'Centro de Custo': c.cc,
          'Tipo de Despesa': c.tipo,
          'Plano Financeiro': c.plano,
          'Valor Mensal (R$)': c.mensal !== null ? Number(c.mensal) : 0,
          'Valor Anual (R$)': c.anual !== null ? Number(c.anual) : null,
          'Obs. Valor Anual': c.anualObs || '',
          'Data Início': c.inicio,
          'Data Término': c.termino,
          'Prazo Denúncia': c.denuncia,
          'Limite Denúncia': c.limiteDenunciaDisplay,
          'Avaliar Continuidade (-30d)': c.alertaDisplay,
          'PDFs Anexados': (c.files && c.files.length) ? c.files.map(function (f) { return f.file_name; }).join(' | ') : 'Não',
          'Ficha de Resumo': c.has_summary ? `Sim (${c.summary_generated_by || 'Sistema'})` : 'Não',
          'Observações': c.observacoes || '',
          'Última Alteração Por': c.updated_by || 'Importação Inicial',
          'Última Atualização': formatTimestamp(c.updated_at)
        };
      });

      const wsContracts = window.XLSX.utils.json_to_sheet(rows);
      wsContracts['!cols'] = [
        { wch: 6 }, { wch: 20 }, { wch: 30 }, { wch: 26 }, { wch: 42 },
        { wch: 10 }, { wch: 20 }, { wch: 44 }, { wch: 18 }, { wch: 14 },
        { wch: 32 }, { wch: 18 }, { wch: 18 }, { wch: 24 }, { wch: 14 },
        { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 22 }, { wch: 28 },
        { wch: 22 }, { wch: 36 }, { wch: 20 }, { wch: 20 }
      ];

      const range = window.XLSX.utils.decode_range(wsContracts['!ref'] || 'A1');
      for (let r = 1; r <= range.e.r; r++) {
        ['L', 'M'].forEach(function (col) {
          const cell = wsContracts[col + (r + 1)];
          if (cell && typeof cell.v === 'number') cell.z = 'R$ #,##0.00';
        });
      }

      const ccTotals = {};
      filtered.forEach(function (c) {
        if (!ccTotals[c.cc]) ccTotals[c.cc] = { ativos: 0, inativos: 0, mensalAtivo: 0, anualAtivo: 0 };
        if (c.isInactive) {
          ccTotals[c.cc].inativos += 1;
        } else {
          ccTotals[c.cc].ativos += 1;
          ccTotals[c.cc].mensalAtivo += (c.mensal || 0);
          ccTotals[c.cc].anualAtivo += (c.anual || 0);
        }
      });
      const summaryRows = Object.keys(ccTotals).sort().map(function (cc) {
        return {
          'Centro de Custo': cc,
          'Ativos': ccTotals[cc].ativos,
          'Inativos': ccTotals[cc].inativos,
          'Total Mensal Ativo (R$)': Number(ccTotals[cc].mensalAtivo.toFixed(2)),
          'Total Anual Ativo (R$)': Number(ccTotals[cc].anualAtivo.toFixed(2))
        };
      });
      summaryRows.push({
        'Centro de Custo': 'TOTAL GERAL',
        'Ativos': summaryRows.reduce(function (a, r) { return a + r['Ativos']; }, 0),
        'Inativos': summaryRows.reduce(function (a, r) { return a + r['Inativos']; }, 0),
        'Total Mensal Ativo (R$)': Number(summaryRows.reduce(function (a, r) { return a + r['Total Mensal Ativo (R$)']; }, 0).toFixed(2)),
        'Total Anual Ativo (R$)': Number(summaryRows.reduce(function (a, r) { return a + r['Total Anual Ativo (R$)']; }, 0).toFixed(2))
      });

      const wsSummary = window.XLSX.utils.json_to_sheet(summaryRows);
      wsSummary['!cols'] = [{ wch: 24 }, { wch: 12 }, { wch: 12 }, { wch: 22 }, { wch: 22 }];
      const sRange = window.XLSX.utils.decode_range(wsSummary['!ref'] || 'A1');
      for (let r = 1; r <= sRange.e.r; r++) {
        ['D', 'E'].forEach(function (col) {
          const cell = wsSummary[col + (r + 1)];
          if (cell && typeof cell.v === 'number') cell.z = 'R$ #,##0.00';
        });
      }

      const wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, wsContracts, 'Contratos');
      window.XLSX.utils.book_append_sheet(wb, wsSummary, 'Resumo por Setor');
      window.XLSX.writeFile(wb, `${filenameBase}.xlsx`);
      showToast(`Planilha Excel (${filtered.length} contratos) exportada!`, false);
      return;
    }

    const headers = ['ID', 'Situação Alerta', 'Detalhe Prazo', 'Status', 'Fornecedor', 'Código', 'CNPJ/CPF', 'Objeto', 'Centro de Custo', 'Tipo', 'Plano Financeiro', 'Mensal (R$)', 'Anual (R$)', 'Obs. Anual', 'Início', 'Término', 'Prazo Denúncia', 'Limite Denúncia', 'Avaliar Continuidade (-30d)', 'PDFs Anexados', 'Ficha de Resumo', 'Observações', 'Alterado Por', 'Última Alteração'];
    const htmlRows = filtered.map(function (c) {
      const pdfsTxt = (c.files && c.files.length) ? c.files.map(function (f) { return f.file_name; }).join(' | ') : 'Não';
      const cells = [
        c.id, c.alertLabel, c.alertSub, c.status, c.fornecedor, c.cod, c.cnpj, c.objeto,
        c.cc, c.tipo, c.plano,
        c.mensal !== null ? c.mensal.toFixed(2).replace('.', ',') : '',
        c.anual !== null ? c.anual.toFixed(2).replace('.', ',') : '',
        c.anualObs, c.inicio, c.termino, c.denuncia, c.limiteDenunciaDisplay, c.alertaDisplay,
        pdfsTxt, c.has_summary ? `Sim (${c.summary_generated_by || 'Sistema'})` : 'Não', c.observacoes || '', c.updated_by || 'Importação Inicial', formatTimestamp(c.updated_at)
      ];
      return '<tr>' + cells.map(function (v) { return `<td>${escapeHtml(v)}</td>`; }).join('') + '</tr>';
    }).join('');
    const html = `<html><head><meta charset="UTF-8"></head><body><table border="1"><thead><tr>${headers.map(function (h) { return `<th>${escapeHtml(h)}</th>`; }).join('')}</tr></thead><tbody>${htmlRows}</tbody></table></body></html>`;
    triggerDownload(new Blob(['\uFEFF' + html], { type: 'application/vnd.ms-excel;charset=utf-8;' }), `${filenameBase}.xls`);
    showToast(`Planilha Excel (.xls) exportada com ${filtered.length} contratos!`, false);
  }

  function exportFilteredCsv() {
    const allEnriched = getEnrichedContracts();
    const filtered = getFilteredContracts(allEnriched);
    const headers = ['ID', 'Situação Alerta', 'Detalhe Prazo', 'Status', 'Fornecedor', 'Código', 'CNPJ/CPF', 'Objeto do Contrato', 'Centro de Custo', 'Tipo', 'Plano Financeiro', 'Mensal (R$)', 'Anual (R$)', 'Obs. Anual', 'Data Início', 'Data Término', 'Prazo Denúncia', 'Limite Denúncia', 'Avaliar Continuidade (-30d)', 'PDFs Anexados', 'Ficha de Resumo', 'Observações', 'Alterado Por', 'Última Atualização'];
    const csvRows = [headers.join(';')];
    filtered.forEach(function (c) {
      const pdfsTxt = (c.files && c.files.length) ? c.files.map(function (f) { return f.file_name; }).join(' | ') : 'Não';
      const vals = [
        c.id, c.alertLabel, c.alertSub, c.status, c.fornecedor, c.cod, c.cnpj, c.objeto,
        c.cc, c.tipo, c.plano,
        c.mensal !== null ? c.mensal.toFixed(2).replace('.', ',') : '',
        c.anual !== null ? c.anual.toFixed(2).replace('.', ',') : '',
        c.anualObs || '', c.inicio, c.termino, c.denuncia, c.limiteDenunciaDisplay, c.alertaDisplay,
        pdfsTxt, c.has_summary ? `Sim (${c.summary_generated_by || 'Sistema'})` : 'Não', c.observacoes || '', c.updated_by || 'Importação Inicial', formatTimestamp(c.updated_at)
      ].map(function (v) { return `"${String(v ?? '').replace(/"/g, '""')}"`; });
      csvRows.push(vals.join(';'));
    });

    triggerDownload(new Blob(['\uFEFF' + csvRows.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), `contratos-objetiva-${state.refDateStr}.csv`);
    showToast(`CSV exportado (${filtered.length} contratos).`, false);
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ==================== CONTROLES DE INTERFACE ====================
  function selectContract(id, scrollToPanel) {
    if (state.selectedId === id && !scrollToPanel) {
      closeDetailPanel();
      updateDashboard();
      return;
    }
    state.selectedId = id;
    const allEnriched = getEnrichedContracts();
    const found = allEnriched.find(function (c) { return c.id === id; });
    updateDashboard();
    if (found) {
      renderDetailPanel(found, true);
      if (scrollToPanel) {
        const panel = document.getElementById('detail-panel');
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }

  function closeDetailPanel() {
    state.selectedId = null;
    const panel = document.getElementById('detail-panel');
    if (panel) panel.classList.remove('is-open');
  }

  function getFilterArrayByGroup(groupKey) {
    const map = {
      alert: 'alertFilters',
      cc: 'ccFilters',
      status: 'statusFilters',
      tipo: 'tipoFilters',
      period: 'periodFilters',
      plano: 'planoFilters',
      gov: 'govFilters'
    };
    return map[groupKey] || null;
  }

  function applyFilters() {
    state.search = (document.getElementById('search-input') || {}).value || '';
    state.currentPage = 1;
    updateDashboard();
  }

  function onSearchInput() {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(applyFilters, 220);
  }

  function toggleFilterValue(groupKey, value) {
    const prop = getFilterArrayByGroup(groupKey);
    if (!prop) return;
    const arr = state[prop];
    const idx = arr.indexOf(value);
    if (idx === -1) arr.push(value);
    else arr.splice(idx, 1);
    state.currentPage = 1;
    updateDashboard();
  }

  function clearFilterGroup(groupKey) {
    const prop = getFilterArrayByGroup(groupKey);
    if (!prop) return;
    state[prop] = [];
    state.currentPage = 1;
    updateDashboard();
  }

  function setAlertFilter(val) {
    if (val === 'all') {
      state.alertFilters = [];
    } else {
      toggleFilterValue('alert', val);
      return;
    }
    state.currentPage = 1;
    updateDashboard();
  }

  function togglePeriodFilter(periodKey) {
    toggleFilterValue('period', periodKey);
  }

  function toggleCcFilter(ccName) {
    toggleFilterValue('cc', ccName);
  }

  function toggleHeatmapCell(ccName, periodKey) {
    const same = state.ccFilters.length === 1 && state.ccFilters[0] === ccName
      && state.periodFilters.length === 1 && state.periodFilters[0] === periodKey;
    if (same) {
      state.ccFilters = [];
      state.periodFilters = [];
    } else {
      state.ccFilters = [ccName];
      state.periodFilters = [periodKey];
    }
    state.currentPage = 1;
    updateDashboard();
  }

  function setRadarMode(mode) {
    state.radarMode = mode === 'bars' ? 'bars' : 'heatmap';
    const btnHm = document.getElementById('radar-btn-heatmap');
    const btnBars = document.getElementById('radar-btn-bars');
    if (btnHm) btnHm.classList.toggle('is-selected-view', state.radarMode === 'heatmap');
    if (btnBars) btnBars.classList.toggle('is-selected-view', state.radarMode === 'bars');
    updateDashboard();
  }

  function togglePlanoFilter(planoName) {
    toggleFilterValue('plano', planoName);
  }

  function setGovFilter(mode, jumpToTable) {
    if (mode === 'all') {
      state.govFilters = [];
    } else if (jumpToTable) {
      if (state.govFilters.indexOf(mode) === -1) state.govFilters.push(mode);
      state.currentPage = 1;
      setViewMode('table');
      return;
    } else {
      toggleFilterValue('gov', mode);
      return;
    }
    state.currentPage = 1;
    updateDashboard();
  }

  function updateGovPanelUi() {
    const sec = document.getElementById('gov-section');
    const btn = document.getElementById('btn-toggle-gov');
    if (sec) sec.classList.toggle('is-collapsed', state.govCollapsed);
    if (btn) {
      btn.setAttribute('aria-expanded', state.govCollapsed ? 'false' : 'true');
      btn.innerHTML = `<i data-lucide="${state.govCollapsed ? 'chevron-down' : 'chevron-up'}" width="14" height="14"></i><span>${state.govCollapsed ? 'Expandir' : 'Recolher'}</span>`;
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function toggleGovPanel() {
    state.govCollapsed = !state.govCollapsed;
    try { localStorage.setItem('obj_gov_collapsed', state.govCollapsed ? '1' : '0'); } catch (e) {}
    updateGovPanelUi();
  }

  function countActiveFilters() {
    return (state.search.trim() ? 1 : 0)
      + state.alertFilters.length
      + state.ccFilters.length
      + state.statusFilters.length
      + state.tipoFilters.length
      + state.periodFilters.length
      + state.planoFilters.length
      + state.govFilters.length;
  }

  function updateFiltersButtonUi(filteredCount) {
    const btn = document.getElementById('btn-toggle-filters');
    const badge = document.getElementById('active-filters-badge');
    const modal = document.getElementById('filters-modal');
    const applyBtn = document.getElementById('btn-apply-filters-count');
    const count = countActiveFilters();
    if (modal) modal.classList.toggle('is-open', state.filtersOpen);
    if (btn) {
      btn.setAttribute('aria-expanded', state.filtersOpen ? 'true' : 'false');
      btn.classList.toggle('is-selected-view', state.filtersOpen || count > 0);
    }
    if (badge) {
      if (count > 0) {
        badge.textContent = String(count);
        badge.style.display = 'inline-flex';
      } else {
        badge.style.display = 'none';
      }
    }
    const countToShow = (typeof filteredCount === 'number') ? filteredCount : state.lastFilteredCount;
    if (applyBtn && typeof countToShow === 'number') {
      applyBtn.innerHTML = `<span>Ver ${countToShow} contrato(s) encontrados</span>`;
    }
  }

  function onPlanoQuickSearch() {
    state.planoQuickSearch = (document.getElementById('plano-quick-search') || {}).value || '';
    populateFilterOptions();
  }

  function toggleFiltersDrawer() {
    state.filtersOpen = !state.filtersOpen;
    updateFiltersButtonUi();
    if (state.filtersOpen) {
      const inp = document.getElementById('search-input');
      if (inp) setTimeout(function () { inp.focus(); }, 120);
    }
  }

  function closeFiltersDrawer() {
    if (!state.filtersOpen) return;
    state.filtersOpen = false;
    updateFiltersButtonUi();
  }

  function clearSearchFilter() {
    state.search = '';
    const inp = document.getElementById('search-input');
    if (inp) inp.value = '';
    state.currentPage = 1;
    updateDashboard();
  }

  function clearStatusFilter() {
    clearFilterGroup('status');
  }

  function clearTipoFilter() {
    clearFilterGroup('tipo');
  }

  function clearAllFilters() {
    state.search = '';
    state.alertFilters = [];
    state.ccFilters = [];
    state.statusFilters = [];
    state.tipoFilters = [];
    state.periodFilters = [];
    state.planoFilters = [];
    state.govFilters = [];
    state.planoQuickSearch = '';
    state.currentPage = 1;
    const inp = document.getElementById('search-input');
    if (inp) inp.value = '';
    const pInp = document.getElementById('plano-quick-search');
    if (pInp) pInp.value = '';
    updateDashboard();
  }

  function onRefDateChange() {
    const inp = document.getElementById('ref-date-input');
    if (inp && inp.value) {
      state.refDateStr = inp.value;
      updateDashboard();
    }
  }

  function resetRefDate() {
    const today = getTodayIso();
    state.refDateStr = today;
    const inp = document.getElementById('ref-date-input');
    if (inp) inp.value = today;
    updateTodayButtonLabel();
    updateDashboard();
  }

  function updateTodayButtonLabel() {
    const btn = document.getElementById('btn-today-label');
    if (btn) btn.textContent = `Hoje (${formatBrDate(parseIsoDate(getTodayIso()))})`;
  }

  function sortBy(field) {
    const realField = field === 'centroCusto' ? 'cc' : field;
    if (state.sortField === realField) {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      state.sortField = realField;
      state.sortDir = 'asc';
    }
    state.currentPage = 1;
    updateDashboard();
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    const btnTable = document.getElementById('view-btn-table');
    const btnCards = document.getElementById('view-btn-cards');
    const btnCharts = document.getElementById('view-btn-charts');
    if (btnTable) btnTable.classList.toggle('is-selected-view', mode === 'table');
    if (btnCards) btnCards.classList.toggle('is-selected-view', mode === 'cards');
    if (btnCharts) btnCharts.classList.toggle('is-selected-view', mode === 'charts');
    updateDashboard();
  }

  function calcAnnualFromMonthly() {
    const mensalVal = Number(document.getElementById('f-mensal').value || 0);
    if (!isNaN(mensalVal)) document.getElementById('f-anual').value = (mensalVal * 12).toFixed(2);
  }

  function updateThemeToggleUi() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const btn = document.getElementById('btn-theme-toggle');
    if (btn) {
      btn.title = isDark ? 'Voltar para o modo claro' : 'Ativar modo escuro';
      btn.innerHTML = `<span class="sidebar-nav-icon"><i data-lucide="${isDark ? 'sun' : 'moon'}" width="17" height="17"></i></span><span class="sidebar-nav-label">${isDark ? 'Modo Claro' : 'Modo Escuro'}</span>`;
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function updateSidebarToggleUi() {
    const isCollapsed = document.documentElement.getAttribute('data-sidebar') === 'collapsed';
    const btn = document.getElementById('btn-sidebar-toggle');
    if (btn) {
      btn.title = isCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral';
      btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
      btn.innerHTML = `<i data-lucide="${isCollapsed ? 'panel-left-open' : 'panel-left-close'}" width="17" height="17"></i>`;
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function toggleSidebar() {
    if (window.innerWidth <= 1024) {
      const sidebar = document.getElementById('app-sidebar');
      if (sidebar && sidebar.classList.contains('is-mobile-open')) {
        closeMobileSidebar();
      } else {
        openMobileSidebar();
      }
      return;
    }
    const isCollapsed = document.documentElement.getAttribute('data-sidebar') === 'collapsed';
    if (isCollapsed) {
      document.documentElement.removeAttribute('data-sidebar');
      try { localStorage.setItem('obj_sidebar_collapsed', '0'); } catch (e) {}
    } else {
      document.documentElement.setAttribute('data-sidebar', 'collapsed');
      try { localStorage.setItem('obj_sidebar_collapsed', '1'); } catch (e) {}
    }
    updateSidebarToggleUi();
  }

  function openMobileSidebar() {
    const sidebar = document.getElementById('app-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (sidebar) sidebar.classList.add('is-mobile-open');
    if (backdrop) backdrop.classList.add('is-open');
  }

  function closeMobileSidebar() {
    const sidebar = document.getElementById('app-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (sidebar) sidebar.classList.remove('is-mobile-open');
    if (backdrop) backdrop.classList.remove('is-open');
  }

  function toggleTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    if (isDark) {
      document.documentElement.removeAttribute('data-theme');
      try { localStorage.setItem('obj_theme', 'light'); } catch (e) {}
    } else {
      document.documentElement.setAttribute('data-theme', 'dark');
      try { localStorage.setItem('obj_theme', 'dark'); } catch (e) {}
    }
    updateThemeToggleUi();
  }

  function init() {
    try {
      state.govCollapsed = localStorage.getItem('obj_gov_collapsed') === '1';
    } catch (e) {}
    updateThemeToggleUi();
    updateSidebarToggleUi();
    updateGovPanelUi();
    const refInput = document.getElementById('ref-date-input');
    if (refInput) refInput.value = state.refDateStr;
    updateTodayButtonLabel();

    document.getElementById('login-form').addEventListener('submit', handleLoginSubmit);
    document.getElementById('setup-form').addEventListener('submit', handleSetupSubmit);
    document.getElementById('register-form').addEventListener('submit', handleRegisterSubmit);
    document.getElementById('forgot-form').addEventListener('submit', handleForgotSubmit);
    document.getElementById('reset-form').addEventListener('submit', handleResetSubmit);
    document.getElementById('contract-form').addEventListener('submit', saveContract);
    document.getElementById('create-user-form').addEventListener('submit', handleCreateUser);
    document.getElementById('password-form').addEventListener('submit', handlePasswordChange);
    document.getElementById('ai-config-form').addEventListener('submit', handleSaveAiConfig);

    ['login-cpf', 'setup-cpf', 'reg-cpf', 'fg-cpf', 'u-cpf'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', function () {
          el.value = formatCpfInput(el.value);
        });
      }
    });

    document.getElementById('f-inicio-no-date').addEventListener('change', syncInicioFieldVisibility);

    const indetCheck = document.getElementById('f-indet');
    const termDate = document.getElementById('f-termino-date');
    const denunciaInp = document.getElementById('f-denuncia');
    indetCheck.addEventListener('change', function () {
      if (indetCheck.checked) {
        termDate.value = '';
        termDate.disabled = true;
      } else {
        termDate.disabled = false;
      }
      updateAlertPreview();
    });
    termDate.addEventListener('change', updateAlertPreview);
    denunciaInp.addEventListener('input', updateAlertPreview);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeMobileSidebar();
        closeFiltersDrawer();
        closeModal();
        closeGlobalHistoryModal();
        closeUsersModal();
        closePasswordModal();
        closeSummaryModal();
        closeAiConfigModal();
      }
    });

    [
      ['filters-modal', closeFiltersDrawer],
      ['contract-modal', closeModal],
      ['history-modal', closeGlobalHistoryModal],
      ['users-modal', closeUsersModal],
      ['password-modal', closePasswordModal],
      ['summary-modal', closeSummaryModal],
      ['ai-config-modal', closeAiConfigModal]
    ].forEach(function (pair) {
      const el = document.getElementById(pair[0]);
      if (el) {
        el.addEventListener('click', function (e) {
          if (e.target === el) pair[1]();
        });
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.user) checkForRemoteUpdates();
    });

    checkAuthStatus();
  }

  window.ObjApp = {
    switchAuthMode: switchAuthMode,
    toggleTheme: toggleTheme,
    toggleSidebar: toggleSidebar,
    openMobileSidebar: openMobileSidebar,
    closeMobileSidebar: closeMobileSidebar,
    logout: logout,
    openUsersModal: openUsersModal,
    closeUsersModal: closeUsersModal,
    approveUser: approveUser,
    rejectUser: rejectUser,
    toggleUserActive: toggleUserActive,
    resetUserPassword: resetUserPassword,
    openPasswordModal: openPasswordModal,
    closePasswordModal: closePasswordModal,
    openSummaryModal: openSummaryModal,
    closeSummaryModal: closeSummaryModal,
    generateAiSummary: generateAiSummary,
    toggleSummaryEdit: toggleSummaryEdit,
    saveManualSummary: saveManualSummary,
    printSummary: printSummary,
    copySummaryText: copySummaryText,
    openAiConfigModal: openAiConfigModal,
    closeAiConfigModal: closeAiConfigModal,
    selectContract: selectContract,
    closeDetailPanel: closeDetailPanel,
    applyFilters: applyFilters,
    onSearchInput: onSearchInput,
    setAlertFilter: setAlertFilter,
    togglePeriodFilter: togglePeriodFilter,
    toggleCcFilter: toggleCcFilter,
    toggleHeatmapCell: toggleHeatmapCell,
    togglePlanoFilter: togglePlanoFilter,
    setGovFilter: setGovFilter,
    toggleGovPanel: toggleGovPanel,
    setRadarMode: setRadarMode,
    toggleFilterValue: toggleFilterValue,
    clearFilterGroup: clearFilterGroup,
    toggleFiltersDrawer: toggleFiltersDrawer,
    closeFiltersDrawer: closeFiltersDrawer,
    onPlanoQuickSearch: onPlanoQuickSearch,
    clearSearchFilter: clearSearchFilter,
    clearStatusFilter: clearStatusFilter,
    clearTipoFilter: clearTipoFilter,
    clearAllFilters: clearAllFilters,
    onRefDateChange: onRefDateChange,
    resetRefDate: resetRefDate,
    sortBy: sortBy,
    goToPage: goToPage,
    setViewMode: setViewMode,
    openNewModal: openNewModal,
    openEditModal: openEditModal,
    openDuplicateModal: openDuplicateModal,
    closeModal: closeModal,
    openGlobalHistoryModal: openGlobalHistoryModal,
    closeGlobalHistoryModal: closeGlobalHistoryModal,
    toggleContractActive: toggleContractActive,
    confirmDelete: confirmDelete,
    calcAnnualFromMonthly: calcAnnualFromMonthly,
    exportFilteredExcel: exportFilteredExcel,
    exportFilteredCsv: exportFilteredCsv,
    refreshNow: function () { loadContracts(false); }
  };

  document.addEventListener('DOMContentLoaded', init);
})();
