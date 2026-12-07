'use strict';

/* 绿洲功能与 Bug 管理器 — 前端逻辑
 * 所有数据均来自本地后端 API（相对路径 /api/...），无本地缓存、无假数据。
 */

const STATUS_TEXT = {
  todo: '待办',
  in_progress: '进行中',
  pending_verification: '待验证',
  blocked: '阻塞',
  done: '已完成',
};

const KIND_TEXT = { feature: '功能', bug: 'Bug' };

/* 分类与 kind 正交，可为空（null 表示未分类）；筛选「未分类」时向 API 传 category=none。
 * 后端负责 none→IS NULL 的映射，空串不参与协议。 */
const CATEGORY_TEXT = {
  map_edit: '地图编辑',
  ui: 'UI制作',
  gameplay: '玩法实现',
  flow: '流程',
  monetization: '商业化',
  model: '模型',
};
const CATEGORY_NONE = 'none';
const SOURCE_TEXT = { real_device: '实机', pie: 'PIE' };
const PRIORITY_TEXT = { low: '低', normal: '普通', high: '高', critical: '紧急' };
const PRIORITY_ORDER = { critical: 0, high: 1, normal: 2, low: 3 };

/* 证据截图只接受后端可安全内联预览的图片类型，避免上传后在浏览器里变成下载文件 */
const EVIDENCE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);
const EVIDENCE_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
const EVIDENCE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

/* 附件用途：attachment=通用/历史默认，reference=用户问题与反馈参考图，
 * pie_evidence=模型完成修改后返回的真实 PIE 实测截图。旧数据只有 attachment，不能推断成验收证据。 */
const ATTACHMENT_PURPOSE = {
  attachment: '通用附件',
  reference: '用户问题 / 反馈参考图',
  pie_evidence: 'PIE 实测证据',
};
const PIE_EVIDENCE_PURPOSE = 'pie_evidence';

const state = {
  projects: [],
  counts: {},          // project_id -> {feature, bug}
  allItems: [],
  items: [],
  records: new Map(),  // item_id -> Record[]
  attachments: new Map(), // item_id -> Attachment[]
  handoffs: new Map(), // item_id -> latest payload
  handoffHistory: new Map(), // item_id -> {records, before, hasMore, loading, error}
  projectId: '',
  itemId: '',
  collapsed: new Set(),
  filters: { q: '', title: '', statuses: [], kind: '', category: '', source: '', priority: '' },
  listLoading: false,
  listError: '',
  projectsError: '',
  detailLoading: false,
  detailError: '',
  maxUploadBytes: 0,
  attachmentPurposes: null, // null=后端未声明；Set=后端支持写入的 purpose 枚举
  readOnly: false,     // 后端 health 声明 read_only 时为 true：隐藏全部写入/执行控件
  /* 桌面端启动能力：只有后端 health 明确声明 launch_target=tern-desktop 且 desktop.admin=false 时，
   * 前端才允许发起 open-omp。旧后端（1.9.0 及更早）没有这两个字段，必须在前端就拦住 POST，
   * 避免源码已改、运行中的服务仍是旧控制台启动链路时误走旧路径。 */
  launchTarget: '',
  desktopCapability: null,
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

/* 静态界面元素必须存在，缺失时直接抛出可读错误，避免静默失败 */
function byId(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error('界面元素缺失：#' + id);
  return node;
}

function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

function toast(message, kind) {
  const root = byId('toast-root');
  const node = document.createElement('div');
  node.className = 'toast' + (kind ? ' is-' + kind : '');
  node.textContent = message;
  root.appendChild(node);
  const ttl = kind === 'error' ? 7000 : 3600;
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .2s ease';
    setTimeout(() => node.remove(), 220);
  }, ttl);
}

/* ------------------------------------------------------------------ */
/* 请求                                                                */
/* ------------------------------------------------------------------ */

async function request(path, options) {
  const opts = options || {};
  const initReq = { method: opts.method || 'GET', headers: Object.assign({}, opts.headers || {}) };
  if (opts.body !== undefined && opts.body !== null) {
    const isBinary = opts.body instanceof Blob || opts.body instanceof ArrayBuffer;
    if (isBinary) {
      initReq.body = opts.body;
    } else {
      initReq.body = JSON.stringify(opts.body);
      initReq.headers['Content-Type'] = 'application/json';
    }
  }
  let res;
  try {
    res = await fetch(path, initReq);
  } catch (err) {
    const detail = err && err.message ? err.message : '网络错误';
    throw new Error('无法连接本地服务：' + detail + '（请确认 start.cmd 终端仍在运行，并从本地服务地址打开本页面）');
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = null; }
  }
  if (!res.ok) {
    const msg = data && data.error ? data.error : '请求失败（HTTP ' + res.status + '）';
    throw new Error(msg);
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* 弹层                                                                */
/* ------------------------------------------------------------------ */

/* 弹窗关闭钩子：图片队列的 ObjectURL 必须随弹窗关闭释放，禁止只靠按钮点击路径清理 */
const modalDisposers = [];
let modalCloseGuard = null;

function registerModalDisposer(fn) {
  if (typeof fn === 'function') modalDisposers.push(fn);
}

function setModalCloseGuard(fn) {
  modalCloseGuard = typeof fn === 'function' ? fn : null;
}

function runModalDisposers() {
  modalCloseGuard = null;
  while (modalDisposers.length) {
    const fn = modalDisposers.pop();
    try { fn(); } catch (err) { console.error(err); }
  }
}

function openModal(config) {
  const root = byId('modal-root');
  if (!root.hidden) runModalDisposers();
  root.hidden = false;
  root.innerHTML = `
    <div class="modal${config.wide ? ' is-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(config.title)}">
      <div class="modal-head">
        <span class="modal-title">${esc(config.title)}</span>
        <button class="icon-btn" type="button" data-action="modal-close" title="关闭">×</button>
      </div>
      <div class="modal-body"></div>
      <div class="modal-foot"></div>
    </div>`;
  const bodyEl = $('.modal-body', root);
  const footEl = $('.modal-foot', root);
  if (typeof config.body === 'string') bodyEl.innerHTML = config.body;
  else if (config.body) bodyEl.appendChild(config.body);
  if (config.footer) footEl.appendChild(config.footer);
  else footEl.innerHTML = '<span class="spacer"></span><button class="btn" type="button" data-action="modal-close">关闭</button>';
  const first = bodyEl.querySelector('input, select, textarea');
  if (first && config.autofocus !== false) first.focus();
  return {
    root: root,
    body: bodyEl,
    foot: footEl,
    setError(message) {
      let box = $('.form-error', bodyEl);
      if (!message) { if (box) box.remove(); return; }
      if (!box) {
        box = document.createElement('div');
        box.className = 'form-error';
        bodyEl.appendChild(box);
      }
      box.textContent = message;
    },
    close: closeModal,
  };
}

function closeModal() {
  if (modalCloseGuard && modalCloseGuard()) return;
  const root = byId('modal-root');
  runModalDisposers();
  root.hidden = true;
  root.innerHTML = '';
}

function confirmModal(config) {
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="warn-box${config.danger ? ' is-danger' : ''}">
      <div>${config.message}</div>
      ${config.details ? `<ul>${config.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
    </div>
    ${config.extra || ''}`;
  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `
    <span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn ${config.danger ? 'btn-danger' : 'btn-primary'}" type="button" data-action="confirm-yes">${esc(config.confirmText || '确认')}</button>`;
  const modal = openModal({ title: config.title, body: body, footer: foot });
  $('[data-action="confirm-yes"]', modal.foot).addEventListener('click', async () => {
    const btn = $('[data-action="confirm-yes"]', modal.foot);
    btn.disabled = true;
    try {
      await config.onConfirm();
      closeModal();
    } catch (err) {
      modal.setError(err && err.message ? err.message : String(err));
      btn.disabled = false;
    }
  });
  return modal;
}

/* ------------------------------------------------------------------ */
/* 标签渲染                                                            */
/* ------------------------------------------------------------------ */

function statusTag(status) {
  return `<span class="tag tag-status-${esc(status)}">${esc(STATUS_TEXT[status] || status || '未设置')}</span>`;
}
function kindTag(kind) {
  return `<span class="tag tag-kind-${esc(kind)}">${esc(KIND_TEXT[kind] || kind)}</span>`;
}
function sourceTag(source) {
  if (!source) return '<span class="tag tag-plain">无来源</span>';
  return `<span class="tag tag-source-${esc(source)}">${esc(SOURCE_TEXT[source] || source)}</span>`;
}
function priorityTag(priority) {
  return `<span class="tag tag-prio-${esc(priority)}">${esc(PRIORITY_TEXT[priority] || priority)}</span>`;
}
/* 分类可为 null：统一显示「未分类」，六类枚举显示中文名 */
function categoryLabel(value) {
  const key = value ? String(value) : '';
  return CATEGORY_TEXT[key] || key || '未分类';
}

/* ------------------------------------------------------------------ */
/* 数据加载                                                            */
/* ------------------------------------------------------------------ */

/* 只读实例（局域网访问）由后端 health 声明；界面隐藏写入控件，强制边界仍在后端白名单 */
function canWrite() {
  return !state.readOnly;
}

function applyReadOnlyUI() {
  const readonly = !canWrite();
  document.body.classList.toggle('is-readonly', readonly);
  const badge = document.getElementById('readonly-badge');
  if (badge) badge.hidden = !readonly;
  ['btn-new-project', 'btn-new-item', 'btn-integration', 'btn-export'].forEach((id) => {
    const node = document.getElementById(id);
    if (node) node.hidden = readonly;
  });
}

async function loadHealth() {
  const node = byId('conn-state');
  try {
    const data = await request('/api/health');
    if (data && data.max_upload_bytes) state.maxUploadBytes = Number(data.max_upload_bytes);
    state.attachmentPurposes = data && Array.isArray(data.attachment_purposes)
      ? new Set(data.attachment_purposes.map((item) => String(item)))
      : null;
    const previousReadOnly = state.readOnly;
    state.readOnly = !!(data && data.read_only);
    state.launchTarget = data && typeof data.launch_target === 'string' ? data.launch_target : '';
    state.desktopCapability = data && data.desktop && typeof data.desktop === 'object' ? data.desktop : null;
    if (data && data.ok) {
      node.dataset.state = 'ok';
      node.textContent = '服务正常' + (data.version ? ' · v' + data.version : '');
    } else {
      node.dataset.state = 'error';
      node.textContent = '服务异常';
    }
    if (previousReadOnly !== state.readOnly) {
      applyReadOnlyUI();
      renderProjectList();
      renderItemList();
      renderDetail();
    }
  } catch (err) {
    node.dataset.state = 'error';
    node.textContent = '服务未连接';
  }
}

async function loadProjects() {
  try {
    const data = await request('/api/projects');
    state.projects = Array.isArray(data) ? data : [];
    state.projectsError = '';
  } catch (err) {
    state.projects = [];
    state.projectsError = err.message || '项目列表加载失败';
  }
  renderProjectList();
}

async function loadCounts() {
  try {
    const data = await request('/api/items');
    state.allItems = Array.isArray(data) ? data : [];
    const counts = {};
    state.allItems.forEach((it) => {
      if (!counts[it.project_id]) counts[it.project_id] = { feature: 0, bug: 0 };
      if (it.kind === 'feature') counts[it.project_id].feature += 1;
      else counts[it.project_id].bug += 1;
    });
    state.counts = counts;
    renderProjectList();
  } catch (err) {
    state.allItems = [];
  }
}

async function loadItems() {
  state.listLoading = true;
  state.listError = '';
  renderItemList();

  const params = new URLSearchParams();
  if (state.projectId) params.set('project_id', state.projectId);
  if (state.filters.q) params.set('q', state.filters.q);
  if (state.filters.title) params.set('title', state.filters.title);
  if (state.filters.kind) params.set('kind', state.filters.kind);
  if (state.filters.category) params.set('category', state.filters.category);
  if (state.filters.source) params.set('source', state.filters.source);
  if (state.filters.statuses.length) params.set('status', state.filters.statuses.join(','));
  const query = params.toString();

  try {
    const data = await request('/api/items' + (query ? '?' + query : ''));
    state.items = Array.isArray(data) ? data : [];
  } catch (err) {
    state.items = [];
    state.listError = err.message || '条目加载失败';
  }
  state.listLoading = false;
  renderItemList();
}

async function loadItemDetail(itemId) {
  if (!itemId) return;
  state.detailLoading = true;
  state.detailError = '';
  renderDetail();
  try {
    const [records, attachments, handoff] = await Promise.all([
      request(`/api/items/${encodeURIComponent(itemId)}/records`),
      request(`/api/items/${encodeURIComponent(itemId)}/attachments`),
      request(`/api/items/${encodeURIComponent(itemId)}/handoff`).catch((err) => ({ __error: err.message || '交接读取失败' })),
    ]);
    state.records.set(itemId, Array.isArray(records) ? records : []);
    state.attachments.set(itemId, Array.isArray(attachments) ? attachments : []);
    state.handoffs.set(itemId, handoff || null);
    state.handoffHistory.delete(itemId);
  } catch (err) {
    state.detailError = err.message || '详情加载失败';
  }
  state.detailLoading = false;
  renderDetail();
}

/* ------------------------------------------------------------------ */
/* 渲染：侧栏项目                                                      */
/* ------------------------------------------------------------------ */

function renderProjectList() {
  const list = byId('project-list');
  if (state.projectsError) {
    list.innerHTML = `<div class="state-box is-error" style="margin:8px 4px;">
      <div class="state-title">项目列表加载失败</div>
      <div class="state-desc">${esc(state.projectsError)}</div>
      <div class="state-actions"><button class="btn btn-sm" type="button" data-action="reload-projects">重试</button></div>
    </div>`;
    renderSidebarFoot();
    return;
  }
  const totalAll = state.allItems.length;
  let html = `<button class="project-item${state.projectId === '' ? ' is-active' : ''}" type="button" data-action="select-project" data-id="">
      <span class="project-row">
        <span class="project-name">全部地图项目</span>
        <span class="project-count">${totalAll}</span>
      </span>
      <span class="project-path is-text">所有已登记工程的条目汇总</span>
    </button>`;

  if (!state.projects.length) {
    html += `<div class="empty" style="padding:22px 12px;">
      <div class="empty-title">还没有地图项目</div>
      <div class="empty-desc">先登记地图工程地址，再在其下建立功能与 Bug。</div>
    </div>`;
  }

  state.projects.forEach((p) => {
    const c = state.counts[p.id] || { feature: 0, bug: 0 };
    html += `<div class="project-item${state.projectId === p.id ? ' is-active' : ''}">
      <button class="project-row" type="button" data-action="select-project" data-id="${esc(p.id)}" style="background:none;border:0;padding:0;width:100%;">
        <span class="project-name" title="${esc(p.name)}">${esc(p.name)}</span>
        <span class="project-count">${c.feature} 功能 · ${c.bug} Bug</span>
      </button>
      <span class="project-path" title="${esc(p.path)}">${esc(p.path)}</span>
      ${planSidebarFlag(p)}
      ${canWrite() ? `<span class="project-tools">
        <button class="icon-btn" type="button" data-action="edit-project" data-id="${esc(p.id)}" title="编辑项目">✎</button>
        <button class="icon-btn danger" type="button" data-action="delete-project" data-id="${esc(p.id)}" title="删除项目">🗑</button>
      </span>` : ''}
    </div>`;
  });

  list.innerHTML = html;
  renderSidebarFoot();
}

function renderSidebarFoot() {
  const foot = byId('sidebar-foot');
  const features = state.allItems.filter((i) => i.kind === 'feature').length;
  const bugs = state.allItems.filter((i) => i.kind === 'bug').length;
  const done = state.allItems.filter((i) => i.kind === 'bug' && i.status === 'done').length;
  foot.innerHTML = `
    <div class="foot-line"><span>功能</span><strong>${features}</strong></div>
    <div class="foot-line"><span>Bug</span><strong>${bugs}</strong></div>
    <div class="foot-line"><span>Bug 已完成</span><strong>${done}</strong></div>`;
}

/* ------------------------------------------------------------------ */
/* 渲染：条目列表                                                      */
/* ------------------------------------------------------------------ */

function sortItems(list) {
  return list.slice().sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority] === undefined ? 9 : PRIORITY_ORDER[a.priority];
    const pb = PRIORITY_ORDER[b.priority] === undefined ? 9 : PRIORITY_ORDER[b.priority];
    if (pa !== pb) return pa - pb;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
}

function renderItemList() {
  const host = byId('item-list');
  const summary = byId('filter-summary');

  const activeFilters = [];
  if (state.filters.q) activeFilters.push(`搜索“${state.filters.q}”`);
  if (state.filters.title) activeFilters.push(`名称“${state.filters.title}”`);
  if (state.filters.statuses.length) {
    activeFilters.push(state.filters.statuses.map((value) => STATUS_TEXT[value] || value).join(' / '));
  }
  if (state.filters.kind) activeFilters.push(KIND_TEXT[state.filters.kind]);
  if (state.filters.category) {
    activeFilters.push('分类「' + (state.filters.category === CATEGORY_NONE ? '未分类' : categoryLabel(state.filters.category)) + '」');
  }
  if (state.filters.source) activeFilters.push(SOURCE_TEXT[state.filters.source]);
  if (state.filters.priority) activeFilters.push(PRIORITY_TEXT[state.filters.priority] + '优先级');

  const visible = state.items.filter((it) => {
    if (state.filters.priority && it.priority !== state.filters.priority) return false;
    return true;
  });

  summary.innerHTML = activeFilters.length
    ? `<span>筛选：${esc(activeFilters.join(' · '))} · 匹配 ${visible.length} 条</span><button class="btn btn-xs" type="button" data-action="reset-filters">清除筛选</button>`
    : `<span>共 ${visible.length} 条条目${state.projectId ? '' : '（全部项目）'}</span>`;

  if (state.listLoading && !state.items.length) {
    host.innerHTML = `<div class="loading-line"><span class="spinner"></span>正在加载条目…</div>
      <div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div>`;
    return;
  }

  if (state.listError) {
    host.innerHTML = `<div class="state-box is-error">
      <div class="state-title">条目加载失败</div>
      <div class="state-desc">${esc(state.listError)}</div>
      <div class="state-actions"><button class="btn btn-sm" type="button" data-action="reload-items">重试</button></div>
    </div>`;
    return;
  }

  if (!visible.length) {
    const filtered = activeFilters.length > 0;
    host.innerHTML = `<div class="empty">
      <div class="empty-title">${filtered ? '没有符合条件的条目' : '还没有任何条目'}</div>
      <div class="empty-desc">${filtered ? '换个关键词，或清除筛选条件重新查看。' : '在当前地图项目下建立功能，并把实机 / PIE 上发现的 Bug 挂到对应功能上。'}</div>
      <div class="empty-actions">
        ${filtered ? '<button class="btn" type="button" data-action="reset-filters">清除筛选</button>' : ''}
        ${canWrite() ? '<button class="btn btn-primary" type="button" data-action="new-item">新增功能 / Bug</button>' : ''}
      </div>
    </div>`;
    return;
  }

  const items = sortItems(visible);
  const visibleIds = new Set(items.map((i) => i.id));
  const childrenByParent = new Map();
  items.forEach((it) => {
    const parentKey = it.parent_id || '';
    if (!childrenByParent.has(parentKey)) childrenByParent.set(parentKey, []);
    childrenByParent.get(parentKey).push(it);
  });
  // 有筛选时忽略折叠状态，保证命中的子项（含已完成 / 待验证）可见；state.collapsed 本身不改，清筛后恢复
  const filtering = activeFilters.length > 0;
  const rendered = new Set();

  /* 多层树遍历使用显式栈 + visited：不用递归调用栈，异常成环数据也会在 visited 命中时停止 */
  function treeHtml(rootNode) {
    let html = '';
    const stack = [{ node: rootNode, depth: 0 }];
    while (stack.length) {
      const frame = stack.pop();
      const node = frame.node;
      if (rendered.has(node.id)) continue;
      rendered.add(node.id);
      const children = childrenByParent.get(node.id) || [];
      const collapsed = state.collapsed.has(node.id) && !filtering;
      html += itemRowHtml(node, {
        depth: frame.depth,
        hasChildren: children.length > 0,
        collapsed: collapsed,
        childCount: children.length,
      });
      if (!collapsed && children.length) {
        // 倒序压栈，保证展示顺序与 childrenByParent 一致
        for (let i = children.length - 1; i >= 0; i -= 1) {
          if (!rendered.has(children[i].id)) stack.push({ node: children[i], depth: frame.depth + 1 });
        }
      }
    }
    return html;
  }

  /* 任意层级树：父级为 null 的功能是天然根；父级不在当前可见集合的命中项单独成组，不因筛选吞掉子项 */
  const roots = items.filter((it) => !it.parent_id || !visibleIds.has(it.parent_id));
  const naturalFeatures = sortItems(roots.filter((it) => it.kind === 'feature' && !it.parent_id));
  const orphanBugs = sortItems(roots.filter((it) => it.kind === 'bug' && !it.parent_id));
  const detached = sortItems(roots.filter((it) => it.parent_id));
  const visibleFeatureCount = items.filter((it) => it.kind === 'feature').length;

  /* 结构可达集合与折叠无关：折叠隐藏的子项不能被后面的兜底分组重新渲染出来 */
  const reachable = new Set();
  const reachStack = roots.slice();
  while (reachStack.length) {
    const node = reachStack.pop();
    if (reachable.has(node.id)) continue;
    reachable.add(node.id);
    (childrenByParent.get(node.id) || []).forEach((child) => {
      if (!reachable.has(child.id)) reachStack.push(child);
    });
  }

  let html = '';

  if (naturalFeatures.length) {
    html += `<div class="list-group-title">功能树（${visibleFeatureCount} 个功能，含多层子项）</div>`;
    naturalFeatures.forEach((f) => { html += treeHtml(f); });
  }

  if (orphanBugs.length) {
    html += `<div class="list-group-title">未挂接功能的 Bug（${orphanBugs.length}）</div>`;
    orphanBugs.forEach((b) => { html += treeHtml(b); });
  }

  if (detached.length) {
    html += `<div class="list-group-title">挂靠父级被筛选排除的条目（${detached.length}）</div>`;
    detached.forEach((it) => { html += treeHtml(it); });
  }

  /* 防御：成环等异常数据也应可见可点，不能因没有根而从列表消失 */
  const remaining = items.filter((it) => !reachable.has(it.id));
  if (remaining.length) {
    html += `<div class="list-group-title">其他条目（${remaining.length}）</div>`;
    remaining.forEach((it) => { html += treeHtml(it); });
  }

  if (!html) {
    html = `<div class="empty"><div class="empty-title">没有可显示的条目</div></div>`;
  }

  host.innerHTML = html;
}

function itemRowHtml(item, opts) {
  const depth = Math.max(0, Number(opts.depth) || 0);
  const child = depth > 0;
  /* 现有样式只给一级子行 16px 缩进；更深层用行内左内边距补足，不改 styles.css */
  const indentStyle = depth > 1 ? ` style="padding-left:${8 + (depth - 1) * 14}px"` : '';

  const toggle = opts.hasChildren
    ? `<button class="item-toggle" type="button" data-action="toggle-feature" data-id="${esc(item.id)}" title="${opts.collapsed ? '展开' : '收起'}">${opts.collapsed ? '▶' : '▼'}</button>`
    : '<span class="item-toggle" aria-hidden="true"></span>';

  const parentName = item.parent_id ? (byIdTitle(item.parent_id) || '') : '';
  const meta = [];
  meta.push(KIND_TEXT[item.kind] || item.kind);
  meta.push(categoryLabel(item.category));
  if (item.parent_id) meta.push('挂于 ' + (parentName || '父级条目'));
  if (item.kind === 'bug' && item.source) meta.push(SOURCE_TEXT[item.source] || item.source);
  if (opts.hasChildren) meta.push(opts.childCount + ' 个子项');

  return `<div class="item-row${child ? ' is-child' : ''}${item.kind === 'feature' ? ' is-feature' : ''}${state.itemId === item.id ? ' is-active' : ''}" role="button" tabindex="0" data-action="select-item" data-id="${esc(item.id)}"${indentStyle}>
    <span class="item-line1">${toggle}<span class="item-title" title="${esc(item.title)}">${esc(item.title)}</span>${statusSelectHtml(item)}</span>
    <span class="item-line2">
      ${item.feedback_count ? `<span class="tag tag-feedback" title="已记录的二次反馈条数">反馈 ${item.feedback_count}</span>` : ''}
      <span>${esc(meta.filter(Boolean).join(' · '))}</span>
      <span class="spacer" style="flex:1 1 auto"></span>
      ${priorityTag(item.priority)}
    </span>
  </div>`;
}

function statusSelectHtml(item) {
  if (!canWrite()) return statusTag(item.status);
  const options = Object.keys(STATUS_TEXT)
    .map((k) => `<option value="${k}"${k === item.status ? ' selected' : ''}>${STATUS_TEXT[k]}</option>`)
    .join('');
  return `<select class="tag status-select tag-status-${esc(item.status)}" data-action="change-status" data-id="${esc(item.id)}" aria-label="修改条目状态" title="直接修改当前状态">${options}</select>`;
}

function byIdTitle(itemId) {
  const found = state.items.find((i) => i.id === itemId) || state.allItems.find((i) => i.id === itemId);
  return found ? found.title : '';
}

/* ------------------------------------------------------------------ */
/* 渲染：详情                                                          */
/* ------------------------------------------------------------------ */

function currentItem() {
  return state.items.find((i) => i.id === state.itemId)
    || state.allItems.find((i) => i.id === state.itemId)
    || null;
}

const HANDOFF_SECTIONS = [
  ['done', '已做'],
  ['changes', '本次改动'],
  ['evidence', '验证证据'],
  ['unverified', '未验证'],
  ['unfinished', '未完成'],
  ['blocked', '阻塞'],
  ['observation', '玩家/PIE/进程/资源当前观察'],
  ['next_steps', '下一步'],
];

function handoffRecordHtml(record, compact) {
  const sections = HANDOFF_SECTIONS.map(([key, label]) => {
    const text = (record.sections && record.sections[key]) || '（未填写）';
    return `<div class="handoff-field"><div class="handoff-field-label">${esc(label)}</div><div class="handoff-field-body">${esc(text)}</div></div>`;
  }).join('');
  return `<div class="handoff-record${compact ? ' is-compact' : ''}">
    <div class="handoff-record-head">
      <span class="tag tag-plain">#${esc(record.server_seq)}</span>
      <span class="tag tag-plain">${esc(record.event_kind)}</span>
      <span class="tag tag-plain">${esc(record.confirmation_level)}</span>
      ${record.branch ? '<span class="tag tag-plain" style="color:var(--warning)">并发分支</span>' : ''}
      <span class="handoff-time">观察 ${esc(fmtTime(record.observed_at))} · 接收 ${esc(fmtTime(record.received_at))}</span>
    </div>
    <div class="handoff-source">run ${esc(record.run_id)} · session ${esc(record.session_id)} · agent ${esc(record.agent_id)}${record.parent_agent_id ? ' · parent ' + esc(record.parent_agent_id) : ''}</div>
    ${compact ? `<details><summary>展开字段</summary>${sections}</details>` : sections}
  </div>`;
}

function renderHandoffCard(item) {
  const payload = state.handoffs.get(item.id);
  if (!payload) return '';
  if (payload.__error) {
    return `<div class="card"><div class="card-head"><span class="card-title">当前进度交接（OMP）</span></div>
      <div class="card-body"><div class="state-box is-error"><div class="state-title">交接读取失败</div>
      <div class="state-desc">${esc(payload.__error)}</div></div></div></div>`;
  }
  const history = state.handoffHistory.get(item.id);
  const before = history ? history.before : payload.seq;
  const hasMore = history ? history.hasMore : (payload.seq || 0) > 0;
  const pending = Array.isArray(payload.pending) ? payload.pending : [];
  const heads = (Array.isArray(payload.heads) ? payload.heads : []).filter((row) => row.unmerged);
  const historyHtml = history && history.records.length
    ? `<div class="handoff-history"><div class="handoff-history-title">历史记录（按服务端序号倒序加载）</div>${history.records.map((row) => handoffRecordHtml(row, true)).join('')}</div>`
    : '';
  return `<div class="card handoff-card" id="item-handoff">
    <div class="card-head">
      <span class="card-title">当前进度交接（OMP）</span>
      <span class="spacer"></span>
      <span class="form-help">最新 seq=${esc(payload.seq || 0)}${hasMore ? ` · 可加载更早历史` : ' · 无更早历史'}</span>
      ${hasMore ? `<button class="btn btn-sm" type="button" data-action="handoff-history" data-id="${esc(item.id)}"${history && history.loading ? ' disabled' : ''}>${history && history.loading ? '加载中…' : '加载更早'}</button>` : ''}
    </div>
    <div class="card-body">
      ${payload.truncated_tail ? '<div class="state-box is-error" style="margin-bottom:8px;"><div class="state-desc">交接文档尾部存在不完整记录块，已忽略且不作为有效证据。</div></div>' : ''}
      ${heads.length ? `<div class="state-box" style="margin-bottom:8px;"><div class="state-desc">并发来源未归并：${esc(heads.map((row) => row.source + '@' + row.server_seq).join('；'))}。最新读数不覆盖其他窗口的新事实，需人工核对。</div></div>` : ''}
      ${pending.length ? `<div class="state-box" style="margin-bottom:8px;"><div class="state-desc">另有 ${pending.length} 条未确认事件（checkpoint/错误/中断），最新确认记录如下。</div></div>` : ''}
      ${payload.latest ? handoffRecordHtml(payload.latest, false) : '<div class="prose is-empty">尚无 OMP 执行记录。文档已按稳定 item ID 初始化；不根据条目状态或历史记录推测执行进度。</div>'}
      ${history && history.error ? `<div class="state-box is-error" style="margin-top:8px;"><div class="state-desc">${esc(history.error)}</div></div>` : ''}
      ${historyHtml}
    </div>
  </div>`;
}

async function loadHandoffHistory(itemId) {
  const payload = state.handoffs.get(itemId);
  const entry = state.handoffHistory.get(itemId) || { records: [], before: payload ? payload.seq : 0, hasMore: true, loading: false, error: '' };
  if (entry.loading) return;
  entry.loading = true;
  entry.error = '';
  state.handoffHistory.set(itemId, entry);
  renderDetail();
  try {
    const data = await request(`/api/items/${encodeURIComponent(itemId)}/handoff/history?before_seq=${encodeURIComponent(entry.before || 0)}&limit=10`);
    entry.records = entry.records.concat(Array.isArray(data.records) ? data.records : []);
    entry.before = data.before_seq;
    entry.hasMore = Boolean(data.has_more);
  } catch (err) {
    entry.error = err.message || '历史加载失败';
  }
  entry.loading = false;
  state.handoffHistory.set(itemId, entry);
  renderDetail();
}

function renderDetail() {
  const host = byId('detail-pane');
  if (state.detailError && state.itemId) {
    host.innerHTML = `<div class="state-box is-error">
      <div class="state-title">详情加载失败</div>
      <div class="state-desc">${esc(state.detailError)}</div>
      <div class="state-actions"><button class="btn btn-sm" type="button" data-action="reload-detail">重试</button></div>
    </div>`;
    return;
  }

  const item = currentItem();
  if (!item) {
    host.innerHTML = renderProjectOverview();
    return;
  }

  const records = state.records.get(item.id) || [];
  const attachments = state.attachments.get(item.id) || [];
  /* 已绑定记录的附件只在对应记录/反馈轮次中出现；条目级卡片只保留 record_id 为空的附件 */
  const itemImages = attachments.filter((att) => !att.record_id && isImageAttachment(att));
  const itemFiles = attachments.filter((att) => !att.record_id && !isImageAttachment(att));
  const boundCount = attachments.length - itemImages.length - itemFiles.length;
  const rounds = buildRecordRounds(records);
  const project = state.projects.find((p) => p.id === item.project_id);

  const childItems = state.allItems.filter((i) => i.parent_id === item.id);
  const parentItem = item.parent_id ? (state.allItems.find((i) => i.id === item.parent_id) || state.items.find((i) => i.id === item.parent_id)) : null;

  const statusOptions = Object.keys(STATUS_TEXT)
    .map((k) => `<option value="${k}"${k === item.status ? ' selected' : ''}>${STATUS_TEXT[k]}</option>`)
    .join('');

  const pieBug = item.kind === 'bug' && item.source === 'pie';
  const verified = records.some((r) => (r.verification || '').trim().length > 0);

  host.innerHTML = `
    <div class="detail-inner">
      <div class="detail-head">
        <div class="detail-head-main">
          <div class="detail-title">${esc(item.title)}</div>
          <div class="detail-sub">
            <span>${kindTag(item.kind)} ${item.kind === 'bug' ? sourceTag(item.source) : ''} ${priorityTag(item.priority)}</span>
            <span>创建于 ${esc(fmtTime(item.created_at))}</span>
            <span>更新于 ${esc(fmtTime(item.updated_at))}</span>
            ${project ? `<span>项目：${esc(project.name)}</span>` : ''}
          </div>
        </div>
        <div class="detail-actions">
          ${canWrite() ? `<button class="btn btn-sm" type="button" data-action="open-omp-item" data-id="${esc(item.id)}">用 OMP 处理此条目</button>
          ${pieBug ? '<button class="btn btn-sm" type="button" data-action="collect-pie">采集 PIE 日志</button>' : ''}
          <button class="btn btn-sm" type="button" data-action="new-feedback" data-id="${esc(item.id)}">二次反馈</button>
          <button class="btn btn-sm" type="button" data-action="edit-item" data-id="${esc(item.id)}">编辑</button>
          <button class="btn btn-sm btn-danger" type="button" data-action="delete-item" data-id="${esc(item.id)}">删除</button>` : ''}
        </div>
      </div>

      <div class="detail-meta">
        <div class="meta-field">
          <span class="meta-label">状态</span>
          ${canWrite() ? `<select class="control control-sm" data-action="change-status" data-id="${esc(item.id)}">${statusOptions}</select>` : statusTag(item.status)}
        </div>
        <div class="meta-field">
          <span class="meta-label">优先级</span>
          <span class="meta-value">${priorityTag(item.priority)}</span>
        </div>
        <div class="meta-field">
          <span class="meta-label">分类</span>
          <span class="meta-value">${item.category ? `<span class="tag tag-plain">${esc(categoryLabel(item.category))}</span>` : '<span style="color:var(--faint)">未分类</span>'}</span>
        </div>
        ${item.kind === 'bug' ? `<div class="meta-field"><span class="meta-label">来源</span><span class="meta-value">${esc(SOURCE_TEXT[item.source] || item.source || '未标注')}</span></div>` : ''}
        ${parentItem ? `<div class="meta-field"><span class="meta-label">上级功能</span><span class="meta-value">${esc(parentItem.title)}</span></div>` : ''}
        ${childItems.length ? `<div class="meta-field"><span class="meta-label">下级条目</span><span class="meta-value">${childItems.length} 个（含多层子项）</span></div>` : ''}
        ${!verified ? '<div class="meta-field"><span class="meta-label">验证</span><span class="meta-value" style="color:var(--warning)">尚无验证结论，不能标记为已完成；可先设为「待验证」并补充验证记录</span></div>' : ''}
        ${item.feedback_count ? `<div class="meta-field"><span class="meta-label">二次反馈</span><span class="meta-value">${item.feedback_count} 次</span></div>` : ''}
      </div>

      ${renderHandoffCard(item)}

      <div class="card">
        <div class="card-head"><span class="card-title">问题描述</span></div>
        <div class="card-body">
          <div class="prose${item.description ? '' : ' is-empty'}">${item.description ? esc(item.description) : '暂无描述。'}</div>
        </div>
      </div>

      <section class="card evidence-card" id="item-user-evidence" tabindex="-1" aria-label="条目级问题截图">
        <div class="card-head">
          <span class="card-title">条目级问题截图（未关联具体反馈）</span>
          <span class="spacer"></span>
          <span class="form-help">当前 ${itemImages.length} 张；只显示未关联具体反馈的条目级图片，已关联某次反馈的图片只在该反馈轮次中展示</span>
        </div>
        <div class="card-body">
          ${itemImages.length
            ? `<div class="evidence-grid">${itemImages.map(evidenceHtml).join('')}</div>`
            : '<div class="evidence-empty"><div class="evidence-empty-title">还没有条目级问题截图</div><div class="evidence-empty-desc">在新增条目弹窗里粘贴 / 拖入截图，或在下方附件区上传；二次反馈里添加的图片会绑定那次反馈，不在这里混排。</div></div>'}
        </div>
      </section>

      ${childItems.length ? `
      <div class="card">
        <div class="card-head"><span class="card-title">下级条目（${childItems.length}）</span><span class="spacer"></span><span class="form-help">含多层功能与 Bug，点击进入详情</span></div>
        <div class="card-body">
          ${sortItems(childItems).map((b) => {
            const grandCount = state.allItems.filter((x) => x.parent_id === b.id).length;
            const line = [KIND_TEXT[b.kind] || b.kind, categoryLabel(b.category), b.kind === 'bug' ? (SOURCE_TEXT[b.source] || '') : '', grandCount ? grandCount + ' 个下级' : ''].filter(Boolean).join(' · ');
            return `
            <button class="item-row" type="button" data-action="select-item" data-id="${esc(b.id)}" style="margin-bottom:4px;">
              <span class="item-line1"><span class="item-title">${esc(b.title)}</span>${statusTag(b.status)}</span>
              <span class="item-line2"><span>${esc(line)}</span><span style="flex:1 1 auto"></span>${priorityTag(b.priority)}</span>
            </button>`; }).join('')}
        </div>
      </div>` : ''}

      <div class="card">
        <div class="card-head">
          <span class="card-title">${rounds.rounds.length ? '反馈轮次与处理记录' : '方案与验证记录'}（${records.length}）</span>
          <span class="spacer"></span>
          ${canWrite() ? `<button class="btn btn-sm btn-primary" type="button" data-action="new-record" data-id="${esc(item.id)}">新增记录</button>` : ''}
        </div>
        <div class="card-body">
          ${state.detailLoading && !records.length
            ? '<div class="loading-line"><span class="spinner"></span>正在加载记录…</div>'
            : (records.length
              ? (rounds.rounds.length
                ? `<div class="round-list">${renderRoundsHtml(rounds.rounds, rounds.pre)}</div>`
                : `<div class="timeline">${records.slice().reverse().map((rec) => recordHtml(rec)).join('')}</div>`)
              : `<div class="empty" style="padding:26px 12px;">
                  <div class="empty-title">还没有方案与验证记录</div>
                  <div class="empty-desc">记录处理方案、实际结果与验证结论；已验证的条目才允许标记为已完成。</div>
                  ${canWrite() ? `<div class="empty-actions"><button class="btn btn-primary" type="button" data-action="new-record" data-id="${esc(item.id)}">新增记录</button></div>` : ''}
                </div>`)}
        </div>
        ${records.length ? `<div class="card-note">${rounds.rounds.length
          ? '最新反馈轮次排在最上面；每条反馈轮次内先显示本次问题，再显示其后的方案与验证记录，PIE 截图内联在对应记录里。'
          : '记录按时间倒序排列；删除记录不会连带删除条目本身。'}</div>` : ''}
      </div>

      <div class="card">
        <div class="card-head">
          <span class="card-title">附件（${itemFiles.length}）</span>
          <span class="spacer"></span>
          ${canWrite() ? `<button class="btn btn-sm" type="button" data-action="pick-files" data-id="${esc(item.id)}">选择文件</button>
          <button class="btn btn-sm" type="button" data-action="paste-text" data-id="${esc(item.id)}">粘贴文本</button>` : ''}
        </div>
        <div class="card-body">
          ${boundCount ? `<div class="form-help">${boundCount} 个附件已绑定到某次反馈或方案记录，只在对应记录 / 反馈轮次中展示，此处不重复列出。</div>` : ''}
          ${itemFiles.length ? `<div class="attach-grid">${itemFiles.map(attachmentHtml).join('')}</div>` : ''}
          ${canWrite() ? `<div class="dropzone" data-dropzone="1">
            <div>把文件或截图拖到这里，或直接 <strong>Ctrl+V 粘贴图片</strong></div>
            <div class="dz-hint">支持图片、文本与任意文件；这里上传的图片只记为条目级问题 / 参考图，不是 PIE 验收证据；要归属某次反馈请在反馈弹窗里添加。</div>
            <div class="dz-actions">
              <button class="btn btn-sm" type="button" data-action="pick-files" data-id="${esc(item.id)}">选择文件</button>
              <button class="btn btn-sm" type="button" data-action="paste-text" data-id="${esc(item.id)}">粘贴文本为附件</button>
            </div>
          </div>` : ''}
        </div>
        ${itemFiles.length ? '<div class="card-note">附件保存在管理器数据库中，删除后释放磁盘空间，不会影响你的工程或原始日志文件。</div>' : ''}
      </div>
    </div>`;
}

function recordFieldHtml(label, value) {
  return `
    <div class="tl-field">
      <div class="tl-field-label">${esc(label)}</div>
      <div class="tl-field-value${value ? '' : ' is-empty'}">${value ? esc(value) : '（未填写）'}</div>
    </div>`;
}

/* records 为 API 返回的升序（created_at,id）：feedback 开启新一轮，其后的 solution 归入该轮；
 * 首个 feedback 之前的 solution 归入「首次反馈前的处理」。无 feedback 时由调用方沿用单时间线。 */
function buildRecordRounds(records) {
  const pre = [];
  const rounds = [];
  let current = null;
  (records || []).forEach((rec) => {
    if (rec.kind === 'feedback') {
      current = { feedback: rec, solutions: [] };
      rounds.push(current);
    } else if (current) {
      current.solutions.push(rec);
    } else {
      pre.push(rec);
    }
  });
  return { pre: pre, rounds: rounds };
}

/* 只取绑定到指定记录的附件：图片与文件都内联在记录/反馈轮次内，不再回落到条目级卡片 */
function recordAttachments(rec) {
  if (!rec || !rec.id) return [];
  return (state.attachments.get(rec.item_id) || []).filter((att) => att.record_id === rec.id);
}

function inlineRecordAttachmentsHtml(rec, emptyText) {
  const atts = recordAttachments(rec);
  if (!atts.length) return emptyText ? `<div class="form-help">${esc(emptyText)}</div>` : '';
  return `<div class="record-attachments">
    <div class="record-attachments-title">附件（${atts.length}）</div>
    <div class="attach-grid">${atts.map((att) => attachmentHtml(att, { showPurpose: true })).join('')}</div>
  </div>`;
}

function renderRoundsHtml(rounds, pre) {
  let html = '';
  /* 最新轮次在上，编号沿用时间顺序「第 N 次反馈」 */
  rounds.slice().reverse().forEach((round, index) => {
    const number = rounds.length - index;
    const feedback = round.feedback;
    const solutions = round.solutions.slice().reverse();
    html += `<section class="round-card" aria-label="第 ${number} 次反馈">
      <div class="round-head">
        <span class="round-title">第 ${number} 次反馈</span>
        ${feedback.title ? `<span class="round-subtitle">${esc(feedback.title)}</span>` : ''}
        <span class="spacer"></span>
        <span class="round-time">${esc(fmtTime(feedback.created_at))}</span>
      </div>
      <div class="round-section">
        <div class="round-section-title">本次反馈问题</div>
        <div class="tl-fields round-fields">
          ${recordFieldHtml('现象与复现步骤', feedback.result)}
          ${recordFieldHtml('期望与影响', feedback.plan)}
        </div>
        ${inlineRecordAttachmentsHtml(feedback, '本次反馈没有上传截图或文件。')}
      </div>
      <div class="round-section">
        <div class="round-section-title">本次解决方案回写（${round.solutions.length}）</div>
        ${solutions.length
          ? `<div class="timeline">${solutions.map((rec) => recordHtml(rec)).join('')}</div>`
          : '<div class="form-help">这次反馈之后还没有方案与验证记录。</div>'}
      </div>
    </section>`;
  });
  if (pre.length) {
    html += `<section class="round-card round-pre" aria-label="首次反馈前的处理">
      <div class="round-head">
        <span class="round-title">首次反馈前的处理</span>
        <span class="spacer"></span>
        <span class="round-time">${pre.length} 条记录</span>
      </div>
      <div class="round-section">
        <div class="timeline">${pre.slice().reverse().map((rec) => recordHtml(rec)).join('')}</div>
      </div>
    </section>`;
  }
  return html;
}

function recordHtml(rec) {
  const isFeedback = rec.kind === 'feedback';
  const pieCount = recordEvidenceCount(rec, PIE_EVIDENCE_PURPOSE);
  const userCount = recordEvidenceCount(rec, 'user');
  const fieldsHtml = isFeedback
    ? recordFieldHtml('反馈现象与复现步骤', rec.result) + recordFieldHtml('期望与影响', rec.plan)
    : recordFieldHtml('处理方案', rec.plan) + recordFieldHtml('实际结果', rec.result) + recordFieldHtml('验证结论', rec.verification);
  return `
    <div class="tl-item${isFeedback ? ' is-feedback' : ''}">
      <div class="tl-rail"><span class="tl-dot"></span></div>
      <div class="tl-card">
        <div class="tl-card-head">
          ${isFeedback ? '<span class="tag tag-feedback">二次反馈</span>' : ''}
          <span class="tl-card-title">${esc(rec.title || (isFeedback ? '二次反馈' : '方案记录'))}</span>
          <span class="tl-time">${esc(fmtTime(rec.created_at))}</span>
          ${pieCount ? `<span class="tag tag-plain" title="本记录关联的 PIE 验收截图，下面内联展示">PIE 截图 ${pieCount}</span>` : ''}
          ${userCount ? `<span class="tag tag-plain" title="本记录关联的问题参考图，下面内联展示">截图 ${userCount}</span>` : ''}
          ${canWrite() ? `<button class="btn btn-xs" type="button" data-action="attach-to-record" data-record="${esc(rec.id)}" data-item="${esc(rec.item_id)}" title="为这条记录添加附件">附件</button>
          <button class="icon-btn" type="button" data-action="delete-record" data-id="${esc(rec.id)}" data-item="${esc(rec.item_id)}" title="删除记录">🗑</button>` : ''}
        </div>
        <div class="tl-fields">
          ${fieldsHtml}
        </div>
        ${inlineRecordAttachmentsHtml(rec)}
      </div>
    </div>`;
}

function attachmentHtml(att, opts) {
  const isImage = (att.mime_type || '').startsWith('image/');
  const isText = (att.mime_type || '').startsWith('text/');
  const ext = (att.filename || '').split('.').pop();
  const top = isImage
    ? `<button class="attach-thumb" type="button" data-action="preview-image" data-id="${esc(att.id)}" title="放大预览">
         <img class="attach-img" src="${esc(att.url || '/api/attachments/' + encodeURIComponent(att.id) + '/content')}" alt="${esc(att.filename)}" loading="lazy">
       </button>`
    : `<div class="attach-file"><span class="attach-icon">${esc((ext || '文件').slice(0, 3).toUpperCase())}</span>
       <span class="attach-name" title="${esc(att.filename)}">${esc(att.filename)}</span></div>`;

  const purposeValue = attachmentPurpose(att);
  const purposeTag = opts && opts.showPurpose
    ? `<div class="attach-purpose"><span class="tag tag-plain">${esc(ATTACHMENT_PURPOSE[purposeValue] || purposeValue)}</span></div>`
    : '';

  const tools = `
    <div class="attach-tools">
      ${isText ? `<button class="btn btn-xs" type="button" data-action="view-text" data-id="${esc(att.id)}">查看</button>` : ''}
      <a class="btn btn-xs" href="${esc(att.url || '/api/attachments/' + encodeURIComponent(att.id) + '/content')}" download="${esc(att.filename)}">下载</a>
      ${canWrite() ? `<button class="btn btn-xs btn-danger" type="button" data-action="delete-attachment" data-id="${esc(att.id)}" data-item="${esc(att.item_id)}">删除</button>` : ''}
    </div>`;

  const meta = isImage
    ? `<div class="attach-file" style="border-top:1px solid var(--rule);">
        <span class="attach-name" title="${esc(att.filename)}">${esc(att.filename)}</span>
        <span class="attach-size">${esc(fmtSize(att.size))}</span>
      </div>`
    : '';

  return `<div class="attach-cell">${purposeTag}${top}${meta}${tools}</div>`;
}

function isImageAttachment(att) {
  return (att && att.mime_type ? String(att.mime_type) : '').toLowerCase().startsWith('image/');
}

/* 旧附件没有 purpose 字段：一律按 attachment 处理，绝不推断成验收证据 */
function attachmentPurpose(att) {
  const value = att && att.purpose ? String(att.purpose).toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(ATTACHMENT_PURPOSE, value) ? value : 'attachment';
}

function isPieEvidenceAttachment(att) {
  return attachmentPurpose(att) === PIE_EVIDENCE_PURPOSE;
}

/* 后端 health 未声明 purpose 能力时返回 false；PIE 证据据此明确拒绝，不静默降级 */
function supportsPurpose(purpose) {
  return !!(state.attachmentPurposes && state.attachmentPurposes.has(purpose));
}

function recordEvidenceCount(rec, purpose) {
  if (!rec || !rec.id) return 0;
  return (state.attachments.get(rec.item_id) || [])
    .filter((att) => {
      if (att.record_id !== rec.id || !isImageAttachment(att)) return false;
      const isPie = isPieEvidenceAttachment(att);
      return purpose === PIE_EVIDENCE_PURPOSE ? isPie : !isPie;
    }).length;
}

/* 图片来源：purpose 区分模型验收证据与用户问题/历史附件，记录标题与时间只读渲染 */
function evidenceSourceLabel(att) {
  const purpose = attachmentPurpose(att);
  let origin;
  if (purpose === PIE_EVIDENCE_PURPOSE) origin = 'PIE 实测证据（模型完成后上传）';
  else if (purpose === 'reference') origin = '用户问题 / 反馈参考图';
  else origin = '历史附件图片 · 未标注用途，不是验收证据';
  if (!att.record_id) return origin + ' · 未关联记录';
  const record = (state.records.get(att.item_id) || []).find((r) => r.id === att.record_id);
  if (!record) return origin + ' · 关联记录不可见';
  const title = record.title || (record.kind === 'feedback' ? '二次反馈' : '方案记录');
  return origin + ' · ' + title + ' · ' + fmtTime(record.created_at);
}

function evidenceHtml(att) {
  const source = evidenceSourceLabel(att);
  return `<div class="evidence-figure">${attachmentHtml(att)}<div class="evidence-source form-help" title="${esc(source)}">${esc(source)}</div></div>`;
}

/* 策划案漂移只提示，不假装自动比对正文：管理器连在线文档都不抓取 */
function planStaleBadge(project) {
  const n = Number(project && project.plan_changed_items) || 0;
  return `<span class="tag tag-plan-stale" title="策划案待复核：${n} 条条目在最近一次核对后有实现改动">策划案待复核（${n} 条实现后未核对）</span>`;
}

function planSidebarFlag(project) {
  if (!project || !project.plan_url || !project.plan_stale) return '';
  return `<span class="project-flag" title="策划案待复核">策划案待复核</span>`;
}

function planCardHtml(project) {
  const url = (project.plan_url || '').trim();
  const link = url
    ? `<a class="plan-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="${esc(url)}">${esc(url)}</a>`
    : '<span style="color:var(--faint)">未登记</span>';
  const checked = project.plan_checked_at ? esc(fmtTime(project.plan_checked_at)) : '未核对';
  const updated = project.plan_updated_at ? esc(project.plan_updated_at) : '未填写';
  return `<div class="card" id="project-plan-card">
    <div class="card-head"><span class="card-title">策划案</span><span class="spacer"></span>
      ${!url ? '<span class="tag tag-plain">未登记策划案</span>' : (project.plan_stale ? planStaleBadge(project) : '')}
      ${canWrite() ? `<button class="btn btn-sm" type="button" data-action="plan-checked" data-id="${esc(project.id)}">标记已核对</button>` : ''}
    </div>
    <div class="card-body">
      <dl class="kv-list">
        <dt>在线文档</dt><dd>${link}</dd>
        <dt>更新标记</dt><dd>${updated}</dd>
        <dt>最近核对</dt><dd>${checked}</dd>
      </dl>
      <div class="form-help">管理器不抓取在线文档正文，也不会自动同步；一致性靠“实现前先读策划案 + 人工核对时间 + 漂移提示”维持。</div>
    </div>
  </div>`;
}

function renderProjectOverview() {
  if (state.projectId) {
    const project = state.projects.find((p) => p.id === state.projectId);
    if (project) {
      const c = state.counts[project.id] || { feature: 0, bug: 0 };
      const items = state.items.filter((i) => i.project_id === project.id);
      const byStatus = { todo: 0, in_progress: 0, pending_verification: 0, blocked: 0, done: 0 };
      items.forEach((i) => { if (byStatus[i.status] !== undefined) byStatus[i.status] += 1; });
      return `
        <div class="detail-inner">
          <div class="detail-head">
            <div class="detail-head-main">
              <div class="detail-title">${esc(project.name)}</div>
              <div class="detail-sub"><span>地图工程</span><span>创建于 ${esc(fmtTime(project.created_at))}</span></div>
            </div>
            <div class="detail-actions">
              ${canWrite() ? `<button class="btn btn-sm" type="button" data-action="open-omp-project" data-id="${esc(project.id)}">用 OMP 处理未完成条目</button>
              <button class="btn btn-sm" type="button" data-action="edit-project" data-id="${esc(project.id)}">编辑项目</button>
              <button class="btn btn-sm" type="button" data-action="new-item" data-project="${esc(project.id)}">新增条目</button>` : ''}
            </div>
          </div>
          <div class="card">
            <div class="card-head"><span class="card-title">工程信息</span></div>
            <div class="card-body">
              <dl class="kv-list">
                <dt>工程地址</dt><dd class="mono">${esc(project.path)}</dd>
                <dt>项目说明</dt><dd${project.description ? '' : ' style="color:var(--faint)"'}>${project.description ? esc(project.description) : '（未填写）'}</dd>
              </dl>
            </div>
          </div>
          <div class="stat-row">
            <div class="stat-box"><div class="stat-num">${c.feature}</div><div class="stat-label">功能</div></div>
            <div class="stat-box"><div class="stat-num">${c.bug}</div><div class="stat-label">Bug</div></div>
            <div class="stat-box"><div class="stat-num">${byStatus.todo}</div><div class="stat-label">待办</div></div>
            <div class="stat-box"><div class="stat-num">${byStatus.in_progress}</div><div class="stat-label">进行中</div></div>
            <div class="stat-box"><div class="stat-num">${byStatus.pending_verification}</div><div class="stat-label">待验证</div></div>
            <div class="stat-box"><div class="stat-num">${byStatus.blocked}</div><div class="stat-label">阻塞</div></div>
            <div class="stat-box"><div class="stat-num">${byStatus.done}</div><div class="stat-label">已完成</div></div>
          </div>
          <div class="card">
            <div class="card-head"><span class="card-title">条目</span><span class="spacer"></span>
              ${canWrite() ? `<button class="btn btn-sm" type="button" data-action="new-item" data-project="${esc(project.id)}">新增条目</button>` : ''}</div>
            <div class="card-body">
              ${items.length
                ? `<div class="timeline">${items.slice(0, 30).map((i) => `
                    <div class="tl-item"><div class="tl-rail"><span class="tl-dot"></span></div>
                    <div class="tl-card"><div class="tl-card-head">
                      <button class="tl-card-title" type="button" data-action="select-item" data-id="${esc(i.id)}" style="background:none;border:0;padding:0;text-align:left;">${esc(i.title)}</button>
                      ${statusTag(i.status)}${i.kind === 'bug' ? sourceTag(i.source) : kindTag('feature')}
                      <span class="tl-time">${esc(fmtTime(i.updated_at))}</span>
                    </div></div></div>`).join('')}</div>`
                : `<div class="empty" style="padding:26px 12px;">
                    <div class="empty-title">该项目下还没有条目</div>
                    <div class="empty-desc">新增功能，并把实机 / PIE 上发现的 Bug 挂到对应功能。</div>
                    ${canWrite() ? `<div class="empty-actions"><button class="btn btn-primary" type="button" data-action="new-item" data-project="${esc(project.id)}">新增条目</button></div>` : ''}
                  </div>`}
            </div>
          </div>
          ${planCardHtml(project)}
        </div>`;
    }
  }

  const features = state.allItems.filter((i) => i.kind === 'feature').length;
  const bugs = state.allItems.filter((i) => i.kind === 'bug').length;
  return `
    <div class="detail-inner">
      <div class="empty" style="padding-top:64px;">
        <div class="empty-title">选择一条功能或 Bug 查看详情</div>
        <div class="empty-desc">左侧按地图工程分组；中间列表可按状态、类型、来源与优先级筛选，也可直接全文搜索。</div>
        ${canWrite() ? `<div class="empty-actions">
          <button class="btn btn-primary" type="button" data-action="new-item">新增功能 / Bug</button>
        </div>` : ''}
      </div>
      <div class="stat-row" style="max-width:560px;">
        <div class="stat-box"><div class="stat-num">${state.projects.length}</div><div class="stat-label">地图项目</div></div>
        <div class="stat-box"><div class="stat-num">${features}</div><div class="stat-label">功能</div></div>
        <div class="stat-box"><div class="stat-num">${bugs}</div><div class="stat-label">Bug</div></div>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 弹窗：项目                                                          */
/* ------------------------------------------------------------------ */

function projectFormHtml(project) {
  const p = project || {};
  return `
    <div class="form-field">
      <label class="form-label" for="pf-name">项目名称<span class="req">*</span></label>
      <input id="pf-name" class="control control-block" type="text" value="${esc(p.name || '')}" placeholder="例如：绿洲·海岛玩法" maxlength="80">
    </div>
    <div class="form-field">
      <label class="form-label" for="pf-path">工程地址<span class="req">*</span></label>
      <input id="pf-path" class="control control-block mono" type="text" value="${esc(p.path || '')}" placeholder="D:/Game/UGCProjects/IslandAuctionKing" maxlength="400">
      <div class="form-help">地图工程根目录（含 Content / Config 的工程路径），用于 PIE 日志定位与工程核验。</div>
    </div>
    <div class="form-field">
      <label class="form-label" for="pf-desc">项目说明</label>
      <textarea id="pf-desc" class="control control-block" rows="3" placeholder="可选：玩法定位、版本分支等">${esc(p.description || '')}</textarea>
    </div>
    <div class="form-field">
      <label class="form-label" for="pf-plan-url">策划案在线文档地址</label>
      <input id="pf-plan-url" class="control control-block mono" type="url" value="${esc(p.plan_url || '')}" placeholder="https://docs.example.com/plan/xxxx" maxlength="2000">
      <div class="form-help">只接受 http(s):// 绝对地址；管理器只登记地址，不抓取在线文档正文。</div>
    </div>
    <div class="form-field">
      <label class="form-label" for="pf-plan-updated">策划案更新标记</label>
      <input id="pf-plan-updated" class="control control-block" type="text" value="${esc(p.plan_updated_at || '')}" placeholder="例如 2026-11-19 或 v3" maxlength="40">
      <div class="form-help">填写策划案自身的更新日期或版本，便于核对实现是否对得上最新策划案。</div>
    </div>`;
}

function openProjectModal(project) {
  const editing = !!project;
  const body = document.createElement('div');
  body.innerHTML = projectFormHtml(project);
  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `<span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn btn-primary" type="button" data-action="save-project" data-id="${editing ? esc(project.id) : ''}">${editing ? '保存修改' : '创建项目'}</button>`;
  const modal = openModal({ title: editing ? '编辑地图项目' : '新增地图项目', body: body, footer: foot });

  $('[data-action="save-project"]', modal.foot).addEventListener('click', async () => {
    const name = $('#pf-name', body).value.trim();
    const path = $('#pf-path', body).value.trim();
    const description = $('#pf-desc', body).value.trim();
    const planUrl = $('#pf-plan-url', body).value.trim();
    const planUpdated = $('#pf-plan-updated', body).value.trim();
    if (!name) { modal.setError('请填写项目名称'); return; }
    if (!path) { modal.setError('请填写工程地址'); return; }
    if (planUrl && !/^https?:\/\//i.test(planUrl)) { modal.setError('策划案在线文档地址必须以 http:// 或 https:// 开头'); return; }
    const btn = $('[data-action="save-project"]', modal.foot);
    btn.disabled = true;
    const payload = { name: name, path: path, description: description, plan_url: planUrl, plan_updated_at: planUpdated };
    try {
      if (editing) {
        await request('/api/projects/' + encodeURIComponent(project.id), { method: 'PATCH', body: payload });
        toast('项目已更新：' + name, 'ok');
      } else {
        await request('/api/projects', { method: 'POST', body: payload });
        toast('项目已创建：' + name, 'ok');
      }
      closeModal();
      await loadProjects();
      await loadCounts();
    } catch (err) {
      modal.setError('保存失败：' + err.message);
      btn.disabled = false;
    }
  });
}

async function deleteProject(projectId) {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return;
  const c = state.counts[projectId] || { feature: 0, bug: 0 };
  const items = state.allItems.filter((i) => i.project_id === projectId);
  const loadedRecords = items.reduce((sum, it) => sum + (state.records.get(it.id) || []).length, 0);
  const loadedAttachments = items.reduce((sum, it) => sum + (state.attachments.get(it.id) || []).length, 0);

  const details = [
    `该项目下的 ${c.feature} 个功能、${c.bug} 个 Bug 会被一并删除`,
    '条目下的方案与验证记录、附件（图片 / 文本 / 日志）会被级联删除，并释放磁盘空间',
    loadedRecords || loadedAttachments
      ? `当前已载入 ${loadedRecords} 条记录、${loadedAttachments} 个附件会一并清除`
      : '当前未载入记录与附件，删除时仍会全部级联清除',
    '不会删除你的原始工程文件、日志或截图源文件',
  ];

  confirmModal({
    title: '删除地图项目',
    danger: true,
    message: `确认删除项目「${project.name}」？此操作不可撤销。`,
    details: details,
    confirmText: '确认删除项目',
    onConfirm: async () => {
      await request('/api/projects/' + encodeURIComponent(projectId), { method: 'DELETE' });
      if (state.projectId === projectId) { state.projectId = ''; state.itemId = ''; }
      toast('项目已删除', 'ok');
      await loadProjects();
      await loadCounts();
      await loadItems();
      renderDetail();
    },
  });
}

async function markPlanChecked(projectId, btn) {
  if (btn) btn.disabled = true;
  try {
    await request('/api/projects/' + encodeURIComponent(projectId) + '/plan-checked', { method: 'POST', body: {} });
    toast('已记录策划案核对时间，漂移提示已重置', 'ok');
    await loadProjects();
    renderDetail();
  } catch (err) {
    toast('标记核对失败：' + err.message, 'error');
    if (btn) btn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* 弹窗：条目                                                          */
/* ------------------------------------------------------------------ */

function featuresOfProject(projectId) {
  return state.allItems.filter((i) => i.kind === 'feature' && i.project_id === projectId);
}

/* 编辑功能时，父级候选必须排除自身与所有后代，避免前端先造出环；后端仍会最终校验 */
function descendantIdsOf(itemId) {
  const out = new Set();
  const queue = [itemId];
  while (queue.length) {
    const currentId = queue.shift();
    state.allItems.forEach((it) => {
      if (it.parent_id === currentId && !out.has(it.id)) {
        out.add(it.id);
        queue.push(it.id);
      }
    });
  }
  return out;
}

function openItemModal(item, presetProjectId) {
  const editing = !!item;
  const current = item || {};
  const projectId = editing ? current.project_id : (presetProjectId || state.projectId || (state.projects[0] && state.projects[0].id) || '');
  const kind = editing ? current.kind : 'feature';
  const bugSource = editing ? (current.source || 'real_device') : 'real_device';
  const parentId = editing ? (current.parent_id || '') : '';

  const projectOptions = state.projects
    .map((p) => `<option value="${esc(p.id)}"${p.id === projectId ? ' selected' : ''}>${esc(p.name)}</option>`)
    .join('');

  const body = document.createElement('div');
  body.innerHTML = `
    <div class="form-field">
      <label class="form-label" for="if-project">所属地图项目<span class="req">*</span></label>
      <select id="if-project" class="control control-block" ${editing ? 'disabled' : ''}>${projectOptions || '<option value="">（请先创建地图项目）</option>'}</select>
      ${editing ? '<div class="form-help">项目归属创建后不可更改。</div>' : ''}
    </div>
    <div class="form-field">
      <label class="form-label" for="if-kind">条目类型<span class="req">*</span></label>
      <select id="if-kind" class="control control-block" ${editing ? 'disabled' : ''}>
        <option value="feature"${kind === 'feature' ? ' selected' : ''}>功能</option>
        <option value="bug"${kind === 'bug' ? ' selected' : ''}>Bug</option>
      </select>
    </div>
    <div class="form-field">
      <label class="form-label" for="if-title">标题<span class="req">*</span></label>
      <input id="if-title" class="control control-block" type="text" value="${esc(current.title || '')}" placeholder="简要描述功能点或问题现象" maxlength="160">
    </div>
    <div class="form-field">
      <label class="form-label" for="if-desc">描述</label>
      <textarea id="if-desc" class="control control-block" rows="4" placeholder="复现步骤、预期与实际表现、影响范围等">${esc(current.description || '')}</textarea>
    </div>
    <div data-evidence-slot="1"></div>
    <div class="form-row">
      <div class="form-field">
        <label class="form-label" for="if-category">分类</label>
        <select id="if-category" class="control control-block">
          <option value=""${current.category ? '' : ' selected'}>未分类</option>
          ${Object.keys(CATEGORY_TEXT).map((k) => `<option value="${k}"${k === current.category ? ' selected' : ''}>${CATEGORY_TEXT[k]}</option>`).join('')}
        </select>
        <div class="form-help">分类与条目类型相互独立，可留空为未分类。</div>
      </div>
      <div class="form-field">
        <label class="form-label" for="if-parent">上级功能</label>
        <select id="if-parent" class="control control-block">
          <option value="">不挂接（顶级条目）</option>
        </select>
        <div class="form-help">功能可挂到同项目的功能上形成多层；Bug 只能挂功能；自挂、跨项目与成环由后端拒绝。</div>
      </div>
    </div>
    <div class="form-row">
      <div class="form-field" data-only="bug">
        <label class="form-label" for="if-source">Bug 来源<span class="req">*</span></label>
        <select id="if-source" class="control control-block">
          <option value="real_device"${bugSource === 'real_device' ? ' selected' : ''}>实机（真机 / 模拟器）</option>
          <option value="pie"${bugSource === 'pie' ? ' selected' : ''}>PIE（编辑器内）</option>
        </select>
      </div>
    </div>
    <div class="form-row">
      <div class="form-field">
        <label class="form-label" for="if-status">状态</label>
        <select id="if-status" class="control control-block">
          ${Object.keys(STATUS_TEXT).map((k) => `<option value="${k}"${k === (current.status || 'todo') ? ' selected' : ''}>${STATUS_TEXT[k]}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label class="form-label" for="if-priority">优先级</label>
        <select id="if-priority" class="control control-block">
          ${Object.keys(PRIORITY_TEXT).map((k) => `<option value="${k}"${k === (current.priority || 'normal') ? ' selected' : ''}>${PRIORITY_TEXT[k]}</option>`).join('')}
        </select>
      </div>
    </div>`;

  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `<span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn btn-primary" type="button" data-action="save-item" data-id="${editing ? esc(item.id) : ''}">${editing ? '保存修改' : '创建条目'}</button>`;

  const modal = openModal({ title: editing ? '编辑条目' : '新增功能 / Bug', body: body, footer: foot, wide: true });

  /* 问题截图只在主记录保存成功后上传；在弹窗内只暂存 File 与缩略图 */
  const evidence = createEvidenceComposer({
    title: '问题截图',
    desc: '这些图片仅作为问题现象的参考图（purpose=reference）暂存在弹窗内；保存条目后才上传，取消不会上传。用户截图不会成为模型验收证据。',
    purpose: 'reference',
  });
  registerModalDisposer(() => evidence.destroy());
  const evidenceSlot = $('[data-evidence-slot]', body);
  if (evidenceSlot) evidenceSlot.replaceWith(evidence.root);

  const kindSel = $('#if-kind', body);
  const projectSel = $('#if-project', body);
  const parentSel = $('#if-parent', body);

  function fillParents() {
    const pid = editing ? current.project_id : projectSel.value;
    const excluded = new Set();
    if (editing) {
      excluded.add(current.id);
      descendantIdsOf(current.id).forEach((childId) => excluded.add(childId));
    }
    const opts = featuresOfProject(pid).filter((f) => !excluded.has(f.id));
    parentSel.innerHTML = '<option value="">不挂接（顶级条目）</option>' +
      opts.map((f) => `<option value="${esc(f.id)}"${f.id === parentId ? ' selected' : ''}>${esc(f.title)}</option>`).join('');
  }

  function syncKind() {
    const isBug = kindSel.value === 'bug';
    $$('[data-only="bug"]', body).forEach((node) => { node.style.display = isBug ? '' : 'none'; });
  }

  kindSel.addEventListener('change', syncKind);
  if (!editing) projectSel.addEventListener('change', fillParents);
  fillParents();
  syncKind();

  const saveBtn = $('[data-action="save-item"]', modal.foot);
  let savedItem = null;

  async function finishSave(saved, savedTitle) {
    closeModal();
    toast(editing ? '条目已更新' : '条目已创建：' + savedTitle, 'ok');
    if (saved && saved.id) state.itemId = saved.id;
    await loadItems();
    await loadCounts();
    await loadItemDetail(state.itemId);
    renderDetail();
  }

  saveBtn.addEventListener('click', async () => {
    /* 主记录已创建、仅截图上传失败：只重传失败截图，不会重复创建条目 */
    if (savedItem) {
      saveBtn.disabled = true;
      saveBtn.textContent = '上传截图…';
      const retry = await evidence.flush(savedItem.id, '');
      if (retry.failed) {
        modal.setError('条目已保存，仍有 ' + retry.failed + ' 张截图上传失败，可继续点「重试上传截图」；这不会重复创建条目。');
        saveBtn.textContent = '重试上传截图';
        saveBtn.disabled = false;
        return;
      }
      await finishSave(savedItem, savedItem.title || '');
      return;
    }

    const title = $('#if-title', body).value.trim();
    const description = $('#if-desc', body).value.trim();
    const type = editing ? current.kind : kindSel.value;
    const pid = editing ? current.project_id : projectSel.value;
    const status = $('#if-status', body).value;
    const priority = $('#if-priority', body).value;

    if (!pid) { modal.setError('请选择所属地图项目'); return; }
    if (!title) { modal.setError('请填写标题'); return; }
    if (status === 'done') {
      const known = editing ? (state.records.get(item.id) || []) : [];
      const verified = known.some((r) => (r.verification || '').trim().length > 0);
      if (!verified) {
        modal.setError('不能直接标记为已完成：请先新增一条带验证结论的方案记录。');
        return;
      }
    }

    const payload = {
      title: title,
      description: description,
      status: status,
      priority: priority,
      category: $('#if-category', body).value || null,
      parent_id: parentSel.value ? parentSel.value : null,
    };
    if (type === 'bug') {
      payload.source = $('#if-source', body).value;
    } else {
      payload.source = null;
    }
    if (!editing) {
      payload.project_id = pid;
      payload.kind = type;
    }

    saveBtn.disabled = true;
    let saved;
    try {
      if (editing) {
        saved = await request('/api/items/' + encodeURIComponent(item.id), { method: 'PATCH', body: payload });
      } else {
        saved = await request('/api/items', { method: 'POST', body: payload });
      }
    } catch (err) {
      modal.setError('保存失败：' + err.message);
      saveBtn.disabled = false;
      return;
    }
    savedItem = saved;
    modal.setError('');
    saveBtn.textContent = '上传截图…';

    const result = await evidence.flush(saved.id, '');
    if (result.failed) {
      modal.setError('条目已保存，但 ' + result.failed + ' 张截图上传失败。点击「重试上传截图」只重传失败的截图，不会重复创建条目。');
      saveBtn.textContent = '重试上传截图';
      saveBtn.disabled = false;
      state.itemId = saved.id;
      await loadItems();
      await loadCounts();
      await loadItemDetail(saved.id);
      renderDetail();
      return;
    }
    await finishSave(saved, title);
  });
}

async function deleteItem(itemId) {
  const item = state.allItems.find((i) => i.id === itemId) || state.items.find((i) => i.id === itemId);
  if (!item) return;
  const descendantIds = descendantIdsOf(itemId);
  const childItems = state.allItems.filter((i) => descendantIds.has(i.id));
  let records = state.records.get(itemId) || [];
  let attachments = state.attachments.get(itemId) || [];
  try {
    const [rs, ats] = await Promise.all([
      request(`/api/items/${encodeURIComponent(itemId)}/records`),
      request(`/api/items/${encodeURIComponent(itemId)}/attachments`),
    ]);
    records = Array.isArray(rs) ? rs : [];
    attachments = Array.isArray(ats) ? ats : [];
  } catch (err) {
    toast('读取级联范围失败，请稍后重试：' + err.message, 'error');
    return;
  }

  const details = [];
  if (childItems.length) {
    const childFeatures = childItems.filter((i) => i.kind === 'feature').length;
    const childBugs = childItems.length - childFeatures;
    const parts = [];
    if (childFeatures) parts.push(`${childFeatures} 个功能`);
    if (childBugs) parts.push(`${childBugs} 个 Bug`);
    details.push(`该条目下 ${childItems.length} 个下级条目（${parts.join('、')}，含多层子项）会被一并级联删除`);
    details.push('所有层级下级条目的方案与验证记录、附件也会一并级联删除');
  }
  if (records.length) details.push(`本条目 ${records.length} 条方案与验证记录会被删除`);
  if (attachments.length) details.push(`本条目 ${attachments.length} 个附件会被删除并释放磁盘空间`);
  if (!details.length) details.push('该条目没有下级数据，删除后不可恢复');
  details.push('不会删除你的原始工程文件、日志或截图源文件');

  confirmModal({
    title: item.kind === 'feature' ? '删除功能' : '删除 Bug',
    danger: true,
    message: `确认删除「${item.title}」？此操作不可撤销。`,
    details: details,
    confirmText: '确认删除',
    onConfirm: async () => {
      await request('/api/items/' + encodeURIComponent(itemId), { method: 'DELETE' });
      if (state.itemId === itemId) { state.itemId = ''; state.records.delete(itemId); state.attachments.delete(itemId); }
      toast('条目已删除', 'ok');
      await loadItems();
      await loadCounts();
      renderDetail();
    },
  });
}

/* ------------------------------------------------------------------ */
/* 状态变更                                                            */
/* ------------------------------------------------------------------ */

async function changeStatus(itemId, status) {
  const item = state.items.find((i) => i.id === itemId) || state.allItems.find((i) => i.id === itemId);
  if (!item || item.status === status) return;
  if (status === 'done') {
    let records = state.records.get(itemId);
    if (!records) {
      // 从列表直接改状态时详情记录尚未加载，先取回再判断验证结论
      await loadItemDetail(itemId);
      records = state.records.get(itemId) || [];
    }
    const verified = records.some((r) => (r.verification || '').trim().length > 0);
    if (!verified) {
      toast('该条目还没有验证结论，不能标记为已完成。请先新增一条带验证结论的方案记录。', 'error');
      renderItemList();
      renderDetail();
      return;
    }
  }
  try {
    await request('/api/items/' + encodeURIComponent(itemId), { method: 'PATCH', body: { status: status } });
    toast('状态已更新为「' + STATUS_TEXT[status] + '」', 'ok');
    await Promise.all([loadItems(), loadCounts()]);
    renderDetail();
  } catch (err) {
    toast('状态更新失败：' + err.message, 'error');
    await loadItems();
    renderDetail();
  }
}

/* ------------------------------------------------------------------ */
/* 方案与验证记录                                                      */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 二次问题反馈                                                        */
/* ------------------------------------------------------------------ */

function openFeedbackModal(itemId) {
  const item = state.items.find((i) => i.id === itemId) || state.allItems.find((i) => i.id === itemId);
  if (!item) return;

  const statusChoices = [
    ['todo', '待办（重新排期）'],
    ['in_progress', '进行中'],
    ['blocked', '阻塞'],
    ['', '不修改状态'],
  ];

  const body = document.createElement('div');
  body.innerHTML = `
    <div class="form-field">
      <label class="form-label" for="fb-title">反馈标题（可选）</label>
      <input id="fb-title" class="control control-block" type="text" maxlength="120" placeholder="例如：上线后第二次复现">
    </div>
    <div class="form-field">
      <label class="form-label" for="fb-content">反馈现象与复现步骤</label>
      <textarea id="fb-content" class="control control-block" rows="4" placeholder="本次看到的现象、触发步骤、与上次的差异（必填）"></textarea>
    </div>
    <div class="form-field">
      <label class="form-label" for="fb-expected">期望与影响（可选）</label>
      <textarea id="fb-expected" class="control control-block" rows="2" placeholder="期望表现、影响范围或涉及地图"></textarea>
    </div>
    <div data-evidence-slot="1"></div>
    <div class="form-field">
      <label class="form-label" for="fb-status">保存后条目状态</label>
      <select id="fb-status" class="control control-block">
        ${statusChoices.map(([value, label]) => `<option value="${value}"${value === 'todo' ? ' selected' : ''}>${label}</option>`).join('')}
      </select>
      <div class="form-help">二次反馈默认把条目改回「待办」；原有方案记录与附件保持不动，之后按正常流程追加新的方案与验证记录。</div>
    </div>`;

  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `<span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn btn-primary" type="button" data-action="save-feedback" data-id="${esc(itemId)}">保存反馈</button>`;

  const modal = openModal({ title: '记录二次问题反馈 · ' + item.title, body: body, footer: foot, wide: true });

  /* 反馈附件在两处硬性约束：先创建反馈记录拿到 record_id，再按 record_id 上传；失败重试不重复建反馈。
   * allowFiles=true：图片按 reference、其他文件按 attachment，全部绑定本次反馈记录，不混入条目级附件。 */
  const evidence = createEvidenceComposer({
    title: '反馈截图与文件',
    desc: '这里添加的图片与文件只属于本次二次反馈记录（上传时绑定本次反馈的 record_id），不是 PIE 验收证据，也不会进入条目级「问题截图」或历史附件。保存反馈后才上传，取消不会上传。',
    purpose: 'reference',
    allowFiles: true,
  });
  registerModalDisposer(() => evidence.destroy());
  const evidenceSlot = $('[data-evidence-slot]', body);
  if (evidenceSlot) evidenceSlot.replaceWith(evidence.root);

  const saveBtn = $('[data-action="save-feedback"]', modal.foot);
  let savedRecord = null;

  async function finishFeedback(savedStatus) {
    closeModal();
    toast('二次反馈已记录' + (savedStatus ? '，条目状态已更新' : ''), 'ok');
    await Promise.all([loadItems(), loadCounts()]);
    await loadItemDetail(itemId);
    renderDetail();
  }

  saveBtn.addEventListener('click', async () => {
    /* 反馈记录已创建，只是截图没传完：只补传失败截图，绝不重复创建反馈 */
    if (savedRecord) {
      saveBtn.disabled = true;
      saveBtn.textContent = '上传附件…';
      const retry = await evidence.flush(itemId, savedRecord.id);
      if (retry.failed) {
        modal.setError('反馈已保存，仍有 ' + retry.failed + ' 个附件上传失败，可继续点「重试上传附件」；不会重复创建反馈记录。');
        saveBtn.textContent = '重试上传附件';
        saveBtn.disabled = false;
        return;
      }
      await finishFeedback($('#fb-status', body).value);
      return;
    }

    const content = $('#fb-content', body).value.trim();
    if (!content) {
      modal.setError('请填写反馈现象与复现步骤');
      return;
    }
    const status = $('#fb-status', body).value;
    const payload = {
      title: $('#fb-title', body).value.trim(),
      content: content,
      expected: $('#fb-expected', body).value.trim(),
    };
    if (status) payload.status = status;

    saveBtn.disabled = true;
    let saved;
    try {
      saved = await request('/api/items/' + encodeURIComponent(itemId) + '/feedback', { method: 'POST', body: payload });
    } catch (err) {
      modal.setError('保存失败：' + err.message);
      saveBtn.disabled = false;
      return;
    }
    savedRecord = saved && saved.id ? saved : null;
    if (!savedRecord) {
      modal.setError('反馈已提交但未返回记录 ID，无法关联附件；请刷新页面确认后再上传。');
      saveBtn.disabled = false;
      return;
    }
    modal.setError('');
    saveBtn.textContent = '上传附件…';

    const result = await evidence.flush(itemId, savedRecord.id);
    if (result.failed) {
      modal.setError('反馈已保存，但 ' + result.failed + ' 个附件上传失败。点击「重试上传附件」只重传失败的附件，不会重复创建反馈记录。');
      saveBtn.textContent = '重试上传附件';
      saveBtn.disabled = false;
      await Promise.all([loadItems(), loadCounts()]);
      await loadItemDetail(itemId);
      renderDetail();
      return;
    }
    await finishFeedback(status);
  });
}

function openRecordModal(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="form-field">
      <label class="form-label" for="rf-title">记录标题</label>
      <input id="rf-title" class="control control-block" type="text" placeholder="例如：第一次尝试的复现与结论" maxlength="120">
    </div>
    <div class="form-field">
      <label class="form-label" for="rf-plan">处理方案</label>
      <textarea id="rf-plan" class="control control-block" rows="3" placeholder="准备怎么定位与修复"></textarea>
    </div>
    <div class="form-field">
      <label class="form-label" for="rf-result">实际结果</label>
      <textarea id="rf-result" class="control control-block" rows="3" placeholder="实际做了什么、现象如何变化"></textarea>
    </div>
    <div class="form-field">
      <label class="form-label" for="rf-verify">验证结论</label>
      <textarea id="rf-verify" class="control control-block" rows="3" placeholder="如何验证：复现步骤、实测表现、通过标准"></textarea>
      <div class="form-help">填写验证结论后，该条目才允许标记为「已完成」；上传 PIE 实测截图前必须先写清真实验证方式与结果。</div>
    </div>
    <div data-pie-slot="1"></div>
    <div class="form-field">
      <label class="form-label" for="rf-status">同步条目状态（可选）</label>
      <select id="rf-status" class="control control-block">
        <option value="">不修改条目状态</option>
        ${Object.keys(STATUS_TEXT).map((k) => `<option value="${k}"${k === item.status ? ' selected' : ''}>${STATUS_TEXT[k]}</option>`).join('')}
      </select>
    </div>`;

  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `<span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn btn-primary" type="button" data-action="save-record" data-id="${esc(itemId)}">保存记录</button>`;

  const modal = openModal({ title: '新增方案与验证记录', body: body, footer: foot, wide: true });

  /* PIE 验收证据只在记录保存成功、拿到 record_id 后上传；取消直接丢弃，绝不上传 */
  const pieEvidence = createEvidenceComposer({
    title: 'PIE 验收证据',
    desc: '只放模型完成修改后返回的真实 PIE 实测截图（purpose=pie_evidence）；保存记录后关联本条记录。截图本身不自动证明来自 PIE，请在验证结论里写清实测方式与结果。',
    purpose: PIE_EVIDENCE_PURPOSE,
  });
  registerModalDisposer(() => pieEvidence.destroy());
  const pieSlot = $('[data-pie-slot]', body);
  if (pieSlot) pieSlot.replaceWith(pieEvidence.root);

  const saveBtn = $('[data-action="save-record"]', modal.foot);
  let savedRecord = null;

  async function finishRecord() {
    closeModal();
    toast('记录已保存', 'ok');
    await loadItems();
    await loadItemDetail(itemId);
    renderDetail();
  }

  saveBtn.addEventListener('click', async () => {
    /* 记录已创建、只是截图没传完：只补传失败截图，绝不重复创建方案记录 */
    if (savedRecord) {
      saveBtn.disabled = true;
      saveBtn.textContent = '上传截图…';
      const retry = await pieEvidence.flush(itemId, savedRecord.id);
      if (retry.failed) {
        modal.setError('记录已保存，仍有 ' + retry.failed + ' 张 PIE 截图上传失败，可继续点「重试上传截图」；不会重复创建记录。');
        saveBtn.textContent = '重试上传截图';
        saveBtn.disabled = false;
        return;
      }
      await finishRecord();
      return;
    }

    const title = $('#rf-title', body).value.trim();
    const plan = $('#rf-plan', body).value.trim();
    const result = $('#rf-result', body).value.trim();
    const verification = $('#rf-verify', body).value.trim();
    const status = $('#rf-status', body).value;

    if (!plan && !result && !verification) {
      modal.setError('请至少填写处理方案、实际结果或验证结论中的一项');
      return;
    }
    if (status === 'done' && !verification) {
      modal.setError('标记为已完成前必须填写验证结论');
      return;
    }
    /* 只有真要上传 PIE 证据时才强制验证结论；纯方案记录仍可不带图保存 */
    if (pieEvidence.pendingCount() > 0) {
      if (!verification) {
        modal.setError('上传 PIE 实测截图前必须填写验证结论：先完成真实 PIE 实测，再写清验证方式与结果。');
        return;
      }
      if (!supportsPurpose(PIE_EVIDENCE_PURPOSE)) {
        modal.setError('当前后端未声明支持附件 purpose=pie_evidence（需要管理器 1.2.0）。为避免把 PIE 证据错记为普通附件，已中止上传；请升级并刷新页面后重试。');
        return;
      }
    }

    const payload = { title: title, plan: plan, result: result, verification: verification };
    if (status) payload.status = status;

    saveBtn.disabled = true;
    let saved;
    try {
      saved = await request('/api/items/' + encodeURIComponent(itemId) + '/records', { method: 'POST', body: payload });
    } catch (err) {
      modal.setError('保存失败：' + err.message);
      saveBtn.disabled = false;
      return;
    }
    savedRecord = saved && saved.id ? saved : null;
    if (!savedRecord) {
      modal.setError('记录已保存但未返回记录 ID，无法关联 PIE 截图；请刷新页面确认后重试上传。');
      saveBtn.disabled = false;
      await loadItemDetail(itemId);
      renderDetail();
      return;
    }
    if (!pieEvidence.pendingCount()) {
      await finishRecord();
      return;
    }
    modal.setError('');
    saveBtn.textContent = '上传截图…';

    const uploadResult = await pieEvidence.flush(itemId, savedRecord.id);
    if (uploadResult.failed) {
      modal.setError('记录已保存，但 ' + uploadResult.failed + ' 张 PIE 截图上传失败。点击「重试上传截图」只重传失败的截图，不会重复创建记录。');
      saveBtn.textContent = '重试上传截图';
      saveBtn.disabled = false;
      await loadItemDetail(itemId);
      renderDetail();
      return;
    }
    await finishRecord();
  });
}

async function deleteRecord(recordId, itemId) {
  confirmModal({
    title: '删除记录',
    danger: true,
    message: '确认删除这条方案与验证记录？删除后不可恢复。',
    details: ['记录删除不会影响条目本身及其附件。'],
    confirmText: '确认删除',
    onConfirm: async () => {
      await request('/api/records/' + encodeURIComponent(recordId), { method: 'DELETE' });
      toast('记录已删除', 'ok');
      await loadItems();
      await loadItemDetail(itemId);
      renderDetail();
    },
  });
}

/* ------------------------------------------------------------------ */
/* 附件                                                                */
/* ------------------------------------------------------------------ */

function isEvidenceImage(file) {
  const type = (file && file.type ? String(file.type) : '').toLowerCase();
  if (EVIDENCE_MIME.has(type)) return true;
  if (type) return false;
  return EVIDENCE_EXT.test((file && file.name) || '');
}

/* 新增条目 / 二次反馈弹窗共用的证据截图暂存队列：
 * 图片只在本弹窗内暂存，保存在内存 File + ObjectURL；关闭弹窗（取消）即释放且不上传。
 * 保存主记录成功后才逐张上传，失败项留在队列里重试，绝不会重复创建主记录。 */
let evidenceSeq = 0;

function createEvidenceComposer(options) {
  const opts = options || {};
  const title = opts.title || '截图';
  const desc = opts.desc || '图片在弹窗内暂存；保存后才上传，取消不会上传。可拖拽、Ctrl+V 粘贴或选择多张。';
  const purpose = opts.purpose || 'attachment';
  const allowFiles = !!opts.allowFiles;
  const unit = allowFiles ? '个附件' : '张截图';
  const queue = [];            // { id, file, url, isImage, status: pending|uploading|failed, message }
  let busy = false;
  let destroyed = false;

  const root = document.createElement('div');
  root.className = 'evidence-composer';
  root.innerHTML = `
    <div class="evidence-composer-head">
      <div class="evidence-composer-title">${esc(title)}</div>
      <div class="evidence-composer-desc">${esc(desc)}</div>
    </div>
    <div class="evidence-dropzone" tabindex="0" role="group" aria-label="${allowFiles ? '截图与文件添加区' : '证据截图添加区'}">
      <div class="evidence-dropzone-title">${allowFiles ? '把截图或文件拖到这里，或按 Ctrl+V 粘贴截图' : '把截图拖到这里，或按 Ctrl+V 粘贴'}</div>
      <div class="evidence-dropzone-hint">${allowFiles
        ? '支持任意文件；图片按反馈参考图处理，其他文件按普通附件处理' + (state.maxUploadBytes ? '，单个不超过 ' + fmtSize(state.maxUploadBytes) : '') + '；可一次多个。'
        : '支持 PNG / JPEG / GIF / WebP / BMP' + (state.maxUploadBytes ? '，单张不超过 ' + fmtSize(state.maxUploadBytes) : '') + '；可一次多张。'}</div>
    </div>
    <div class="evidence-pending-grid"></div>
    <div class="evidence-upload-status" role="status" aria-live="polite"></div>
    <div class="evidence-composer-actions">
      <button class="btn btn-sm" type="button" data-action="evidence-pick">${allowFiles ? '选择图片 / 文件' : '选择图片'}</button>
      <span class="evidence-composer-desc">也可以直接在弹窗输入框里粘贴截图</span>
      <input class="evidence-file-input" type="file" accept="${allowFiles ? '' : EVIDENCE_ACCEPT}" multiple hidden>
    </div>`;

  const zone = $('.evidence-dropzone', root);
  const input = $('.evidence-file-input', root);
  const grid = $('.evidence-pending-grid', root);
  const statusEl = $('.evidence-upload-status', root);

  function setStatus(text, tone) {
    statusEl.textContent = text || '';
    statusEl.classList.toggle('is-busy', tone === 'busy');
    statusEl.classList.toggle('is-error', tone === 'error');
    statusEl.classList.toggle('is-ok', tone === 'ok');
    statusEl.dataset.state = tone || '';
  }

  function renderQueue() {
    grid.hidden = !queue.length;
    grid.innerHTML = queue.map((entry) => {
      const statusText = entry.status === 'failed' ? '上传失败' : (entry.status === 'uploading' ? '上传中…' : '待上传');
      const stateClass = entry.status === 'uploading' ? ' is-uploading' : (entry.status === 'failed' ? ' is-error' : '');
      const name = entry.file.name || (entry.isImage ? '粘贴的截图' : '未命名文件');
      const ext = (name.split('.').pop() || '文件').slice(0, 3).toUpperCase();
      const thumb = entry.isImage
        ? `<div class="evidence-pending-thumb"><img src="${esc(entry.url)}" alt="${esc(name)}" loading="lazy"></div>`
        : `<div class="evidence-pending-thumb is-file"><span>${esc(ext)}</span></div>`;
      return `<div class="evidence-pending-item${stateClass}" data-pending="${esc(entry.id)}">
        ${thumb}
        <div class="evidence-pending-text">
          <div class="evidence-pending-name" title="${esc(name)}">${esc(name)}</div>
          <div class="evidence-pending-meta">${esc(fmtSize(entry.file.size))} · ${esc(statusText)}${entry.message ? '：' + esc(entry.message) : ''}</div>
        </div>
        <button class="icon-btn evidence-pending-remove" type="button" data-action="evidence-remove" data-pending="${esc(entry.id)}" title="移除${entry.isImage ? '这张截图' : '这个文件'}"${busy ? ' disabled' : ''}>×</button>
      </div>`;
    }).join('');
    $$('[data-action="evidence-pick"]', root).forEach((btn) => { btn.disabled = busy; });
  }

  function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    let added = 0;
    const rejected = [];
    list.forEach((file) => {
      const name = file.name || (allowFiles ? '未命名文件' : '粘贴的截图');
      const isImage = isEvidenceImage(file);
      if (!isImage && !allowFiles) { rejected.push(name + '：不是支持的图片类型'); return; }
      if (state.maxUploadBytes && file.size > state.maxUploadBytes) {
        rejected.push(name + '：超过上限 ' + fmtSize(state.maxUploadBytes));
        return;
      }
      queue.push({
        id: 'ev' + (++evidenceSeq),
        file: file,
        url: isImage ? URL.createObjectURL(file) : '',
        isImage: isImage,
        status: 'pending',
        message: '',
      });
      added += 1;
    });
    renderQueue();
    if (rejected.length) setStatus('已跳过 ' + rejected.length + ' 个文件 — ' + rejected.join('；'), 'error');
    else if (added) setStatus('已添加 ' + queue.length + ' ' + unit + '，保存后自动上传。');
  }

  function removeEntry(pendingId) {
    if (busy) return;
    const index = queue.findIndex((entry) => entry.id === pendingId);
    if (index < 0) return;
    if (queue[index].url) URL.revokeObjectURL(queue[index].url);
    queue.splice(index, 1);
    renderQueue();
    setStatus(queue.length ? '剩余 ' + queue.length + ' ' + unit + '待上传。' : '待上传列表已清空。');
  }

  function pick() {
    if (busy) return;
    input.click();
  }

  input.addEventListener('change', () => {
    addFiles(input.files);
    input.value = '';
  });
  zone.addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target === input) return;
    pick();
  });
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick();
    }
  });
  root.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    if (target.dataset.action === 'evidence-pick') {
      e.stopPropagation();
      pick();
      return;
    }
    if (target.dataset.action === 'evidence-remove') {
      e.stopPropagation();
      removeEntry(target.dataset.pending);
    }
  });

  /* 拖放只认本组件内的放置区，多图一次入队；不冒泡到详情页的旧上传区 */
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!busy) zone.classList.add('is-over');
  });
  zone.addEventListener('dragleave', (e) => {
    e.stopPropagation();
    zone.classList.remove('is-over');
  });
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    zone.classList.remove('is-over');
    if (busy) { setStatus('正在上传，请等待完成后再添加截图。'); return; }
    addFiles(e.dataTransfer && e.dataTransfer.files);
  });

  /* 弹窗内任意输入焦点粘贴图片都进本队列；文本粘贴不拦截，保持原行为 */
  const onPaste = (e) => {
    if (destroyed || !root.isConnected) return;
    const clipboard = e.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files || []).filter(isEvidenceImage);
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    if (busy) { setStatus('正在上传，请等待完成后再添加截图。'); return; }
    addFiles(files);
  };
  document.addEventListener('paste', onPaste, true);

  /* 逐张上传：本次 flush 只对入队快照各尝试一次，失败项原样保留到用户点重试，绝不自动重传。
   * allowFiles 时图片用 opts.purpose，非图片固定 attachment，二者都绑定同一个 record_id。 */
  async function flush(itemId, recordId) {
    if (!queue.length) return { uploaded: 0, failed: 0 };
    const batch = queue.slice();
    busy = true;
    renderQueue();
    setModalCloseGuard(() => {
      toast('正在上传' + (allowFiles ? '附件' : '截图') + '，请等待上传结束再关闭弹窗。', 'error');
      return true;
    });
    let uploaded = 0;
    try {
      for (const entry of batch) {
        if (queue.indexOf(entry) < 0) continue;
        entry.status = 'uploading';
        entry.message = '';
        renderQueue();
        setStatus('正在上传' + (allowFiles ? '附件' : '截图') + '（剩余 ' + queue.length + ' ' + unit + '）…', 'busy');
        try {
          const entryPurpose = entry.isImage ? purpose : 'attachment';
          await uploadAttachmentFile(entry.file, itemId, recordId, entryPurpose);
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          if (entry.url) URL.revokeObjectURL(entry.url);
          uploaded += 1;
          renderQueue();
        } catch (err) {
          entry.status = 'failed';
          entry.message = err && err.message ? err.message : String(err);
          renderQueue();
        }
      }
    } finally {
      busy = false;
      setModalCloseGuard(null);
      renderQueue();
    }
    const failed = queue.length;
    if (failed) {
      const messages = Array.from(new Set(queue.map((entry) => entry.message).filter(Boolean)));
      setStatus(uploaded
        ? `已上传 ${uploaded} ${unit}，${failed} ${unit}失败：` + messages.join('；')
        : `上传失败 ${failed} ${unit}：` + messages.join('；'), 'error');
    } else {
      setStatus(uploaded ? `已上传 ${uploaded} ${unit}。` : '', uploaded ? 'ok' : '');
    }
    return { uploaded: uploaded, failed: failed };
  }

  function destroy() {
    destroyed = true;
    document.removeEventListener('paste', onPaste, true);
    queue.forEach((entry) => { if (entry.url) URL.revokeObjectURL(entry.url); });
    queue.length = 0;
  }

  return {
    root: root,
    flush: flush,
    destroy: destroy,
    pendingCount: () => queue.length,
  };
}

async function uploadAttachmentFile(file, itemId, recordId, purpose) {
  const target = itemId || state.itemId;
  if (!target) throw new Error('请先选中一个功能或 Bug');
  const wanted = purpose || 'attachment';
  if (wanted === PIE_EVIDENCE_PURPOSE && !supportsPurpose(wanted)) {
    throw new Error('后端未声明支持附件 purpose=pie_evidence（需要管理器 1.2.0）；为避免把 PIE 证据错记为普通附件，已拒绝上传。');
  }
  const params = new URLSearchParams();
  params.set('filename', file.name || 'pasted.png');
  if (recordId) params.set('record_id', recordId);
  /* 后端声明支持才传 purpose；旧后端缺省即 attachment，PIE 证据绝不静默降级 */
  if (wanted !== 'attachment' && supportsPurpose(wanted)) params.set('purpose', wanted);
  return request(`/api/items/${encodeURIComponent(target)}/attachments?${params.toString()}`, {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
  });
}

async function uploadFiles(files, itemId, recordId) {
  const target = itemId || state.itemId;
  if (!target) { toast('请先选中一个功能或 Bug', 'error'); return; }
  const list = Array.from(files || []);
  if (!list.length) return;
  let okCount = 0;
  for (const file of list) {
    if (state.maxUploadBytes && file.size > state.maxUploadBytes) {
      toast(`「${file.name || '文件'}」超过上传上限 ${fmtSize(state.maxUploadBytes)}`, 'error');
      continue;
    }
    try {
      const purpose = (file.type || '').toLowerCase().startsWith('image/') ? 'reference' : 'attachment';
      await uploadAttachmentFile(file, target, recordId, purpose);
      okCount += 1;
    } catch (err) {
      toast(`上传「${file.name || '文件'}」失败：${err.message}`, 'error');
    }
  }
  if (okCount) toast(`已上传 ${okCount} 个附件`, 'ok');
  await loadItemDetail(target);
  renderDetail();
}

function pickFiles(itemId, recordId) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.addEventListener('change', () => {
    if (input.files && input.files.length) uploadFiles(input.files, itemId || state.itemId, recordId);
  });
  input.click();
}

function openPasteTextModal(itemId) {
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="form-field">
      <label class="form-label" for="tf-name">文件名</label>
      <input id="tf-name" class="control control-block" type="text" value="笔记.txt" maxlength="120">
    </div>
    <div class="form-field">
      <label class="form-label" for="tf-text">文本内容</label>
      <textarea id="tf-text" class="control control-block" rows="10" placeholder="粘贴或输入要保存为附件的文本"></textarea>
    </div>`;
  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `<span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn btn-primary" type="button" data-action="save-text" data-id="${esc(itemId || state.itemId)}">保存为附件</button>`;
  const modal = openModal({ title: '粘贴文本为附件', body: body, footer: foot });

  $('[data-action="save-text"]', modal.foot).addEventListener('click', async () => {
    const text = $('#tf-text', body).value;
    if (!text.trim()) { modal.setError('请输入文本内容'); return; }
    let name = $('#tf-name', body).value.trim() || '笔记.txt';
    if (!/\.[a-z0-9]+$/i.test(name)) name += '.txt';
    const btn = $('[data-action="save-text"]', modal.foot);
    btn.disabled = true;
    try {
      const params = new URLSearchParams();
      params.set('filename', name);
      await request(`/api/items/${encodeURIComponent(itemId || state.itemId)}/attachments?${params.toString()}`, {
        method: 'POST',
        body: new Blob([text], { type: 'text/plain;charset=utf-8' }),
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      });
      closeModal();
      toast('文本附件已保存：' + name, 'ok');
      await loadItemDetail(itemId || state.itemId);
      renderDetail();
    } catch (err) {
      modal.setError('保存失败：' + err.message);
      btn.disabled = false;
    }
  });
}

async function deleteAttachment(attId, itemId) {
  confirmModal({
    title: '删除附件',
    danger: true,
    message: '确认删除该附件？删除后释放磁盘空间，不可恢复。',
    details: ['不会影响你的原始工程文件、日志或截图源文件。'],
    confirmText: '确认删除',
    onConfirm: async () => {
      await request('/api/attachments/' + encodeURIComponent(attId), { method: 'DELETE' });
      toast('附件已删除', 'ok');
      await loadItemDetail(itemId || state.itemId);
      renderDetail();
    },
  });
}

async function viewTextAttachment(attId) {
  const atts = state.attachments.get(state.itemId) || [];
  const att = atts.find((a) => a.id === attId);
  try {
    const url = att && att.url ? att.url : '/api/attachments/' + encodeURIComponent(attId) + '/content';
    const res = await fetch(url);
    if (!res.ok) throw new Error('读取失败（HTTP ' + res.status + '）');
    const text = await res.text();
    const body = document.createElement('div');
    body.innerHTML = `<pre class="text-preview"></pre>`;
    $('.text-preview', body).textContent = text;
    openModal({ title: att ? att.filename : '文本附件', body: body, wide: true });
  } catch (err) {
    toast('读取文本附件失败：' + err.message, 'error');
  }
}

/* 灯箱 */

function openLightbox(attId) {
  const atts = state.attachments.get(state.itemId) || [];
  const att = atts.find((a) => a.id === attId);
  if (!att) return;
  const url = att.url || '/api/attachments/' + encodeURIComponent(att.id) + '/content';
  const box = byId('lightbox');
  box.hidden = false;
  box.innerHTML = `
    <div class="lb-bar">
      <span class="lb-name" title="${esc(att.filename)}">${esc(att.filename)} · ${esc(fmtSize(att.size))}</span>
      <a class="lb-btn" href="${esc(url)}" download="${esc(att.filename)}">下载</a>
      ${canWrite() ? `<button class="lb-btn" type="button" data-action="delete-attachment" data-id="${esc(att.id)}" data-item="${esc(att.item_id)}">删除</button>` : ''}
      <button class="lb-btn" type="button" data-action="close-lightbox">关闭 (Esc)</button>
    </div>
    <div class="lb-stage"><img src="${esc(url)}" alt="${esc(att.filename)}"></div>`;
}

function closeLightbox() {
  const box = byId('lightbox');
  box.hidden = true;
  box.innerHTML = '';
}

/* ------------------------------------------------------------------ */
/* PIE 日志采集                                                        */
/* ------------------------------------------------------------------ */

/* 桌面端启动能力：后端 health 必须明确声明 launch_target=tern-desktop，desktop.target=tern
 * 且 desktop.admin=false；旧后端（1.9.0 及更早）没有这些标记时，前端直接阻止发起 POST，
 * 避免源码与运行服务版本交错时误走旧「新开独立控制台」链路；页面只提示，不伪造能力。 */
function desktopLaunchReady() {
  return state.launchTarget === 'tern-desktop' && state.desktopCapability
    && state.desktopCapability.target === 'tern' && state.desktopCapability.admin === false;
}

/* 启动 OMP 交互会话：先弹「任务名称」输入框（可空）、「查看同步策划案」（默认关闭）。
 * 条目范围默认预填该条目的精确标题；标题不在当前列表时从 GET /api/items/{id} 读取，绝不拿伪标题凑合。
 * 用户可清空或改名；显式留空时请求传空串，后端按「不指定任务名」处理。
 * 查看同步策划案每次默认关闭且不记忆：显式提交 view_plan，false 时后端提示词不读策划案并明确跳过。
 * 启动位置固定为用户正在运行的唯一 Tern 窗口：服务端在该窗口新建对话并拉起托管 OMP，
 * 不再另开独立控制台；没有 Tern 窗口时服务端返回 503，多窗口返回 409，管理员启动返回 409。
 * HTTP 成功只表示已创建对话，OMP 是否就绪以 Tern 内实际画面为准，不保证问题已被修复。 */
async function openOmp(scope, id) {
  if (!id) return;
  if (!desktopLaunchReady()) {
    toast('当前运行的服务仍是旧版启动链路，不能在 Tern 中新建 OMP 对话；请重启管理器（python server.py）后刷新页面。', 'error');
    return;
  }
  let prefillTitle = '';
  let prefillError = '';
  if (scope === 'items') {
    let item = state.items.find((i) => i.id === id) || state.allItems.find((i) => i.id === id);
    if (!item) {
      try {
        item = await request('/api/items/' + encodeURIComponent(id));
      } catch (err) {
        prefillError = err && err.message ? err.message : String(err);
      }
    }
    // task_name 服务端上限 80 字符，输入框 maxlength=80；超长标题按前 80 字符预填，避免提交必失败
    prefillTitle = item && item.title ? String(item.title).slice(0, 80) : '';
  }
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="form-field">
      <label class="form-label" for="omp-task-name">任务名称（可空）</label>
      <input id="omp-task-name" class="control control-block" type="text" maxlength="80" value="${esc(prefillTitle)}" placeholder="${scope === 'items' ? '默认使用本条目标题，可修改或清空' : '例如：修复登录报错；留空则不指定任务名'}">
      ${scope === 'items' ? '<div class="form-help">已预填本条目标题；清空后提交等同不指定任务名。</div>' : '<div class="form-help">项目范围不预填标题，留空则沿用 OMP 自身默认命名。</div>'}
    </div>
    <div class="form-field">
      <label class="filter-check" for="omp-view-plan">
        <input id="omp-view-plan" type="checkbox">
        查看同步策划案（默认关闭）
      </label>
      <div class="form-help">默认不勾选，且每次打开都从关闭开始，不记忆上次选择。关闭时不读取策划案，也不要求先查看或同步；勾选后才按项目登记的策划案地址恢复原有「先读策划案」要求。</div>
    </div>
    <div class="form-field">
      <div class="form-help">启动位置：在你当前正在运行的 Tern 窗口里新建一个对话并运行托管 OMP，不再另开独立控制台。请保持只有一个 Tern 窗口；没有 Tern 窗口时不会启动，多个窗口时不会猜测目标。</div>
    </div>
    <div class="form-field">
      <div class="form-help">当前桌面端不支持以管理员身份新建 OMP 对话（Tern 由普通用户运行）；审批沿用 OMP 全局配置。</div>
    </div>
    <div class="form-field">
      <div class="form-label">任务名用于新会话命名、终端窗口标题与微信回传；由管理器在拉起 OMP 时写入子进程环境变量；留空则沿用 OMP 自身默认命名。</div>
    </div>`;
  const foot = document.createElement('div');
  foot.style.display = 'contents';
  foot.innerHTML = `<span class="spacer"></span>
    <button class="btn" type="button" data-action="modal-close">取消</button>
    <button class="btn btn-primary" type="button" data-action="confirm-open-omp">启动 OMP</button>`;
  const modal = openModal({ title: scope === 'items' ? '用 OMP 处理此条目' : '用 OMP 处理未完成条目', body: body, footer: foot });
  if (prefillError) modal.setError('未能读取条目标题（' + prefillError + '），可手动填写任务名。');
  const nameInput = $('#omp-task-name', body);
  const planInput = $('#omp-view-plan', body);
  const confirmBtn = $('[data-action="confirm-open-omp"]', modal.foot);
  /* 在途 guard：一次 unknown/已提交结果之前不得在同一弹窗重复提交（Enter 与点击共用）。 */
  let launching = false;
  const launch = async () => {
    if (launching) return;
    const taskName = nameInput.value.trim();
    const viewPlan = Boolean(planInput && planInput.checked);
    if (!desktopLaunchReady()) {
      modal.setError('当前运行的服务仍是旧版启动链路，无法在 Tern 中新建 OMP 对话；请重启管理器后刷新页面。');
      return;
    }
    launching = true;
    confirmBtn.disabled = true;
    try {
      const payload = { run_as_admin: false, view_plan: viewPlan };
      if (scope === 'items') {
        /* 显式传空串：用户清空预填标题时，1.8.0 后端才会按「不指定任务名」处理；
         * 省略字段会触发后端按条目标题回填，违背用户清空意图。 */
        payload.task_name = taskName;
      } else if (taskName) {
        payload.task_name = taskName;
      }
      const data = await request(`/api/${scope}/${encodeURIComponent(id)}/open-omp`, { method: 'POST', body: payload });
      const pending = data && data.pending ? `，目标 ${data.pending} 条未完成` : '';
      const named = data && data.task_name ? `，任务名「${data.task_name}」` : '';
      const planMode = data && data.view_plan ? '，查看同步策划案' : '，未查看同步策划案';
      if (!data || data.created !== true) {
        /* unknown/未确认：请求已提交，是否创建未知；保留弹窗与禁用按钮，不重放、不另启。 */
        modal.setError(`请求已提交，是否创建未知，请先确认，勿重复（${(data && data.launch_detail) || '结果未知'}）。`);
        return;
      }
      /* created 只证明 Tern 标签页/块已创建，不代表 OMP 已就绪或问题已修复。 */
      closeModal();
      const tabText = data && data.tab_id ? `，Tern 标签页 ${data.tab_id}` : '';
      toast(`已在 Tern 新建对话并提交启动 OMP（普通权限${planMode}${tabText}${pending}${named}）；是否就绪以 Tern 画面为准，管理器不保证修复结果。`, 'ok');
    } catch (err) {
      modal.setError('启动 OMP 失败：' + err.message);
      confirmBtn.disabled = false;
      launching = false;
    }
  };
  confirmBtn.addEventListener('click', launch);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); launch(); }
  });
}

async function collectPieLogs(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;
  const btn = $('[data-action="collect-pie"]');
  if (btn) { btn.disabled = true; btn.textContent = '采集中…'; }
  try {
    const data = await request(`/api/items/${encodeURIComponent(itemId)}/collect-pie-logs`, { method: 'POST' });
    const summary = (data && data.summary) ? String(data.summary) : '采集完成。';
    toast('PIE 日志采集完成：' + summary, 'ok');
    await loadItems();
    await loadItemDetail(itemId);
    renderDetail();
  } catch (err) {
    toast('PIE 日志采集失败：' + err.message, 'error');
    renderDetail();
  }
}

/* ------------------------------------------------------------------ */
/* AI 接入 / 导出                                                       */
/* ------------------------------------------------------------------ */

async function openIntegrationModal() {
  const body = document.createElement('div');
  body.innerHTML = '<div class="loading-line"><span class="spinner"></span>正在读取接入配置…</div>';
  const modal = openModal({ title: 'AI 接入配置', body: body, wide: true });
  try {
    const data = await request('/api/integration');
    const args = Array.isArray(data.mcp_args)
      ? data.mcp_args
      : (typeof data.mcp_args === 'string' && data.mcp_args ? data.mcp_args.split(/\s+/) : []);
    const config = {
      mcpServers: {
        'oasis-manager': {
          command: data.mcp_command || 'python',
          args: args,
        },
      },
    };
    const configText = typeof data.mcp_config === 'string'
      ? data.mcp_config
      : (data.mcp_config ? JSON.stringify(data.mcp_config, null, 2) : JSON.stringify(config, null, 2));
    const lines = [
      ['服务地址', data.base_url || '(同源相对路径 /api)'],
      ['MCP 命令', data.mcp_command || '(未提供)'],
      ['MCP 参数', args.length ? args.join(' ') : '(无)'],
      ['Skill 路径', data.skill_path || '(未提供)'],
    ];
    const extra = Object.keys(data)
      .filter((k) => !['base_url', 'mcp_command', 'mcp_args', 'skill_path'].includes(k))
      .map((k) => [k, typeof data[k] === 'object' ? JSON.stringify(data[k]) : String(data[k])]);

    body.innerHTML = `
      <dl class="kv-list">
        ${lines.concat(extra).map(([k, v]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd>`).join('')}
      </dl>
      <div class="divider"></div>
      <div class="form-label">复制到 AI 客户端的 MCP 配置片段</div>
      <pre class="code-block" id="mcp-config"></pre>
      <div class="inline-actions" style="margin-top:10px;">
        <button class="btn btn-sm btn-primary" type="button" data-action="copy-config">复制配置</button>
        <span class="form-help" id="copy-hint" style="margin:0;"></span>
      </div>`;
    $('#mcp-config', body).textContent = configText;
    $('[data-action="copy-config"]', body).addEventListener('click', async () => {
      const text = configText;
      const hint = $('#copy-hint', body);
      try {
        await navigator.clipboard.writeText(text);
        hint.textContent = '已复制到剪贴板。';
      } catch (err) {
        const range = document.createRange();
        range.selectNodeContents($('#mcp-config', body));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        hint.textContent = '自动复制被浏览器阻止，请手动复制上方内容。';
      }
    });
  } catch (err) {
    body.innerHTML = `<div class="state-box is-error">
      <div class="state-title">读取接入配置失败</div>
      <div class="state-desc">${esc(err.message)}</div>
      <div class="state-actions"><button class="btn btn-sm" type="button" data-action="reload-integration">重试</button></div>
    </div>`;
  }
  return modal;
}

async function exportAll() {
  const btn = byId('btn-export');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '导出中…';
  try {
    const data = await request('/api/export');
    const text = JSON.stringify(data, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `oasis-manager-export-${stamp()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    const n = data && data.items ? data.items.length : 0;
    toast(`导出完成，共 ${n} 条条目`, 'ok');
  } catch (err) {
    toast('导出失败：' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */

function defaultFilters() {
  return { q: '', title: '', statuses: [], kind: '', category: '', source: '', priority: '' };
}

/* 状态多选与输入框是 DOM 状态，筛选数据在 state.filters；两者必须同步，避免清筛后 UI 残留旧勾选 */
function syncFilterUI() {
  const titleInput = document.getElementById('filter-title');
  if (titleInput) titleInput.value = state.filters.title;
  const search = document.getElementById('global-search');
  if (search) search.value = state.filters.q;
  const clear = document.getElementById('search-clear');
  if (clear) clear.hidden = !state.filters.q;
  ['kind', 'category', 'source', 'priority'].forEach((key) => {
    const node = document.getElementById('filter-' + key);
    if (node) node.value = state.filters[key] || '';
  });
  $$('[data-status-value]').forEach((node) => {
    node.checked = state.filters.statuses.includes(node.dataset.statusValue);
  });
}

function readStatusFilter() {
  return $$('[data-status-value]')
    .filter((node) => node.checked)
    .map((node) => node.dataset.statusValue);
}

function resetFilters() {
  state.filters = defaultFilters();
  syncFilterUI();
  loadItems();
}

function bindEvents() {
  byId('btn-new-project').addEventListener('click', () => openProjectModal(null));
  byId('btn-new-item').addEventListener('click', (e) => openItemModal(null, e.currentTarget.dataset.project || ''));
  byId('btn-integration').addEventListener('click', () => openIntegrationModal());
  byId('btn-export').addEventListener('click', () => exportAll());

  const search = byId('global-search');
  const clear = byId('search-clear');
  const runSearch = debounce(() => {
    state.filters.q = search.value.trim();
    loadItems();
  }, 250);
  search.addEventListener('input', () => {
    clear.hidden = !search.value;
    runSearch();
  });
  clear.addEventListener('click', () => {
    search.value = '';
    clear.hidden = true;
    state.filters.q = '';
    loadItems();
    search.focus();
  });

  const titleFilter = byId('filter-title');
  const runTitleFilter = debounce(() => {
    state.filters.title = titleFilter.value.trim();
    loadItems();
  }, 250);
  titleFilter.addEventListener('input', runTitleFilter);

  $$('[data-status-value]').forEach((node) => {
    node.addEventListener('change', () => {
      state.filters.statuses = readStatusFilter();
      loadItems();
    });
  });

  ['filter-kind', 'filter-category', 'filter-source', 'filter-priority'].forEach((id) => {
    byId(id).addEventListener('change', (e) => {
      const key = id.replace('filter-', '');
      state.filters[key] = e.target.value;
      loadItems();
    });
  });

  document.addEventListener('click', async (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;

    switch (action) {
      case 'modal-close':
        closeModal();
        break;
      case 'close-lightbox':
        closeLightbox();
        break;
      case 'reload-projects':
        await Promise.all([loadHealth(), loadProjects(), loadCounts()]);
        break;
      case 'reload-items':
        await Promise.all([loadHealth(), loadItems(), loadCounts()]);
        break;
      case 'reload-detail':
        await loadItemDetail(state.itemId);
        break;
      case 'reload-integration':
        closeModal();
        openIntegrationModal();
        break;
      case 'select-project':
        state.projectId = id || '';
        state.itemId = '';
        state.records.clear();
        state.attachments.clear();
        state.handoffs.clear();
        state.handoffHistory.clear();
        renderProjectList();
        await loadItems();
        renderDetail();
        break;
      case 'handoff-history':
        await loadHandoffHistory(id);
        break;
      case 'edit-project':
        openProjectModal(state.projects.find((p) => p.id === id));
        break;
      case 'delete-project':
        deleteProject(id);
        break;
      case 'plan-checked':
        await markPlanChecked(id, target);
        break;
      case 'new-item':
        openItemModal(null, target.dataset.project || state.projectId || '');
        break;
      case 'select-item':
        state.itemId = id;
        renderItemList();
        await loadItemDetail(id);
        renderDetail();
        break;
      case 'toggle-feature':
        if (state.collapsed.has(id)) state.collapsed.delete(id); else state.collapsed.add(id);
        renderItemList();
        break;
      case 'edit-item':
        openItemModal(state.items.find((i) => i.id === id));
        break;
      case 'delete-item':
        deleteItem(id);
        break;
      case 'change-status':
        break;
      case 'new-feedback':
        openFeedbackModal(id);
        break;
      case 'new-record':
        openRecordModal(id);
        break;
      case 'delete-record':
        deleteRecord(id, target.dataset.item);
        break;
      case 'pick-files':
        pickFiles(id, target.dataset.record || '');
        break;
      case 'attach-to-record':
        pickFiles(target.dataset.item || state.itemId, target.dataset.record || '');
        break;
      case 'paste-text':
        openPasteTextModal(id);
        break;
      case 'delete-attachment':
        closeLightbox();
        deleteAttachment(id, target.dataset.item);
        break;
      case 'preview-image':
        openLightbox(id);
        break;
      case 'view-text':
        viewTextAttachment(id);
        break;
      case 'collect-pie':
        await collectPieLogs(id);
        break;
      case 'open-omp-project':
        await openOmp('projects', id);
        break;
      case 'open-omp-item':
        await openOmp('items', id);
        break;
      case 'reset-filters':
        resetFilters();
        break;
      default:
        break;
    }
  });

  document.addEventListener('change', (e) => {
    const target = e.target.closest('[data-action="change-status"]');
    if (!target) return;
    changeStatus(target.dataset.id, target.value);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('div[role="button"][data-action]')) {
      e.preventDefault();
      e.target.click();
      return;
    }
    if (e.key === 'Escape') {
      if (!byId('lightbox').hidden) { closeLightbox(); return; }
      if (!byId('modal-root').hidden) { closeModal(); return; }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      byId('global-search').focus();
      byId('global-search').select();
    }
  });

  // 只读实例不注册上传相关监听：粘贴与拖拽都不会发起写请求
  if (canWrite()) {
  // 粘贴图片：弹窗打开时只由弹窗内的证据队列接收，绝不把图片上传到背后已选中的旧条目
  document.addEventListener('paste', (e) => {
    if (!byId('modal-root').hidden) return;
    const clipboard = e.clipboardData;
    if (!clipboard || !clipboard.files) return;
    const files = Array.from(clipboard.files).filter((f) => (f.type || '').startsWith('image/'));
    if (!files.length) return;
    const inField = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
    if (inField && !(e.target.closest && e.target.closest('.dropzone'))) return;
    if (!state.itemId) {
      toast('请先选中一个功能或 Bug，再粘贴图片', 'error');
      e.preventDefault();
      return;
    }
    e.preventDefault();
    uploadFiles(files, state.itemId);
  });

  // 拖拽上传
  const detail = byId('detail-pane');
  const overZones = new WeakSet();
  detail.addEventListener('dragover', (e) => {
    const zone = e.target.closest && e.target.closest('[data-dropzone]');
    if (!zone) return;
    e.preventDefault();
    zone.classList.add('is-over');
    overZones.add(zone);
  });
  detail.addEventListener('dragleave', (e) => {
    const zone = e.target.closest && e.target.closest('[data-dropzone]');
    if (zone && overZones.has(zone)) {
      zone.classList.remove('is-over');
      overZones.delete(zone);
    }
  });
  detail.addEventListener('drop', (e) => {
    const zone = e.target.closest && e.target.closest('[data-dropzone]');
    if (!zone) return;
    e.preventDefault();
    zone.classList.remove('is-over');
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (!files.length) return;
    if (!state.itemId) { toast('请先选中一个功能或 Bug', 'error'); return; }
    uploadFiles(files, state.itemId);
  });
  }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  // 先拿 health 的 read_only，再决定是否注册上传监听与渲染写控件
  await loadHealth();
  bindEvents();
  renderItemList();
  renderDetail();
  await loadProjects();
  await loadCounts();
  await loadItems();
  renderDetail();
}

/* CSP script-src 'self' 禁止内联事件处理器，破图统一在捕获阶段隐藏 */
document.addEventListener('error', (event) => {
  const img = event.target;
  if (img && img.tagName === 'IMG' && img.classList.contains('attach-img')) img.style.visibility = 'hidden';
}, true);

/* 双击 web/index.html 时页面来自 file://，浏览器必然拒绝相对 API 请求；
   这里给出确定可用的本地服务入口，而不是让用户对 Failed to fetch 反复重试。 */
function renderFileOriginHelp() {
  const target = 'http://127.0.0.1:18766/';
  document.title = '请通过本地服务打开 · 功能与Bug管理器';
  document.body.innerHTML = `
    <div class="state-box" style="max-width:560px;margin:96px auto;padding:18px 20px;">
      <div class="state-title">当前页面是本地文件，无法访问管理器接口</div>
      <div class="state-desc">直接双击 <strong>web/index.html</strong> 时页面地址是 file://，浏览器会拦截它对本机服务的请求，项目与条目因此加载失败；数据库内容没有丢失。</div>
      <div class="state-desc">双击安装目录中的 <strong>start.cmd</strong> 并保持终端开启，再使用下面的地址；若启动时指定了 --port，请把端口换成实际值。</div>
      <div class="state-actions" style="margin-top:14px;">
        <a class="btn btn-primary" style="display:inline-flex;align-items:center" href="${target}">打开 ${target}</a>
      </div>
    </div>`;
}

if (location.protocol === 'file:') {
  renderFileOriginHelp();
} else {
  init().catch((err) => {
    console.error(err);
    const host = document.getElementById('detail-pane');
    if (!host) return;
    host.innerHTML = `<div class="state-box is-error">
      <div class="state-title">界面初始化失败</div>
      <div class="state-desc">${esc(err && err.message ? err.message : String(err))}</div>
      <div class="state-actions"><button class="btn btn-sm" type="button" data-action="reload-page">重新加载</button></div>
    </div>`;
    const retry = host.querySelector('[data-action="reload-page"]');
    if (retry) retry.addEventListener('click', () => location.reload());
  });
}
