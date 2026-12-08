'use strict';

/* 图片处理：全部在浏览器本地运行，不向服务器发送图片。 */

const $ = (id) => document.getElementById(id);
const clampInt = (value, min, max, fallback) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

let toastTimer = 0;
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 4200 : 2800);
}

/* 页面内确认框（替代原生 confirm，移动端体验一致） */
let modalResolve = null;
function confirmDialog({ title, message, confirmText = '确定', cancelText = '取消', extraText = '' }) {
  return new Promise((resolve) => {
    modalResolve = resolve;
    $('modal-title').textContent = title;
    $('modal-message').textContent = message;
    $('modal-confirm').textContent = confirmText;
    $('modal-cancel').textContent = cancelText;
    $('modal-extra').textContent = extraText;
    $('modal-extra').hidden = !extraText;
    $('modal-backdrop').hidden = false;
    $('modal-confirm').focus();
  });
}
function closeModal(result) {
  $('modal-backdrop').hidden = true;
  if (modalResolve) modalResolve(result);
  modalResolve = null;
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}
function cloneCanvas(source) {
  const canvas = makeCanvas(source.width, source.height);
  canvas.getContext('2d').drawImage(source, 0, 0);
  return canvas;
}
function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片导出失败'))), 'image/png');
  });
}
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function safeFilename(name, fallback) {
  const cleaned = String(name || '').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').trim();
  return cleaned || fallback;
}

/* ---------------- 状态 ---------------- */
const state = {
  tab: 'split',
  splitMode: 'count', // count | size
  source: null,       // {canvas, name, width, height}
  frames: [],         // {id, name, canvas, origin, disabled}
  selectedFrameId: null,
  mergeItems: [],     // {id, name, canvas, origin}
  selectedMergeId: null,
  internalClipboard: null, // {name, canvas} 页面内复制的兜底
  lastSplitCols: null,
  videoMode: 'time',  // time | frame
  video: null,        // {url, name, duration, width, height}
  markers: [],        // 手动标记的时间点（秒，已排序）
  videoFrames: [],    // 抽帧结果 {id, name, canvas, origin}
  selectedVideoFrameId: null,
  extracting: false,
  extractCancelled: false,
  lightbox: { listKey: 'frames', index: 0, zoom100: false },
  player: { playing: false, index: 0, direction: 1, raf: 0, lastTime: 0 },
};

const selectedFrameIndex = () => state.frames.findIndex((f) => f.id === state.selectedFrameId);
const selectedMergeIndex = () => state.mergeItems.findIndex((f) => f.id === state.selectedMergeId);
const selectedVideoFrameIndex = () => state.videoFrames.findIndex((f) => f.id === state.selectedVideoFrameId);
const clampFloat = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/* ---------------- 图片载入 ---------------- */
async function fileToCanvas(file) {
  let bitmap = null;
  let url = null;
  try {
    if (window.createImageBitmap) {
      try { bitmap = await createImageBitmap(file); } catch (_) { bitmap = null; }
    }
    let width; let height; let drawSource;
    if (bitmap) {
      width = bitmap.width; height = bitmap.height; drawSource = bitmap;
    } else {
      url = URL.createObjectURL(file);
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('无法读取这张图片'));
        img.src = url;
      });
      width = img.naturalWidth || img.width || 512;
      height = img.naturalHeight || img.height || 512;
      drawSource = img;
    }
    if (!width || !height) throw new Error('无法读取图片尺寸');
    if (width * height > 120_000_000) throw new Error('图片像素过大，浏览器可能无法处理');
    const canvas = makeCanvas(width, height);
    canvas.getContext('2d').drawImage(drawSource, 0, 0, width, height);
    return canvas;
  } finally {
    if (bitmap && bitmap.close) bitmap.close();
    if (url) URL.revokeObjectURL(url);
  }
}

async function filesToItems(files, origin) {
  const imageFiles = [...files].filter((f) => f && (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(f.name || '')));
  if (!imageFiles.length) throw new Error('没有找到可用的图片');
  const items = [];
  for (const file of imageFiles) {
    const canvas = await fileToCanvas(file);
    items.push({
      id: uid(),
      name: safeFilename(file.name, origin === 'paste' ? '粘贴的图片' : '图片'),
      canvas,
      origin,
    });
  }
  return items;
}

/* 插入到选中项之后；未选中则落到最后。多张时保持原顺序。 */
function insertAfterSelected(list, selectedId, newItems) {
  const idx = list.findIndex((item) => item.id === selectedId);
  const at = idx >= 0 ? idx + 1 : list.length;
  list.splice(at, 0, ...newItems);
  return at;
}

/* ---------------- 分割计算 ---------------- */
function splitParams() {
  return {
    cols: clampInt($('split-cols').value, 1, 200, 4),
    rows: clampInt($('split-rows').value, 1, 200, 1),
    cellW: clampInt($('cell-w').value, 1, 100000, 128),
    cellH: clampInt($('cell-h').value, 1, 100000, 128),
    offsetX: clampInt($('offset-x').value, 0, 100000, 0),
    offsetY: clampInt($('offset-y').value, 0, 100000, 0),
    spacingX: clampInt($('spacing-x').value, 0, 100000, 0),
    spacingY: clampInt($('spacing-y').value, 0, 100000, 0),
    keepEmpty: $('keep-empty').checked,
  };
}

/* 把 total 分成 count 份整数，余数分配到前面几份。 */
function distribute(total, count) {
  const base = Math.floor(total / count);
  const rem = total - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
}

function computeRects() {
  if (!state.source) return { rects: [], error: '' };
  const p = splitParams();
  const W = state.source.width;
  const H = state.source.height;
  const rects = [];

  if (state.splitMode === 'count') {
    const availW = W - p.offsetX - p.spacingX * (p.cols - 1);
    const availH = H - p.offsetY - p.spacingY * (p.rows - 1);
    if (availW < p.cols || availH < p.rows) {
      return { rects: [], error: '偏移或间距过大，剩余区域不足以按当前行列分割。' };
    }
    const widths = distribute(availW, p.cols);
    const heights = distribute(availH, p.rows);
    let y = p.offsetY;
    for (let r = 0; r < p.rows; r++) {
      let x = p.offsetX;
      for (let c = 0; c < p.cols; c++) {
        rects.push({ x, y, w: widths[c], h: heights[r], row: r, col: c });
        x += widths[c] + p.spacingX;
      }
      y += heights[r] + p.spacingY;
    }
    return { rects, cols: p.cols, rows: p.rows, error: '' };
  }

  const cols = Math.floor((W - p.offsetX + p.spacingX) / (p.cellW + p.spacingX));
  const rows = Math.floor((H - p.offsetY + p.spacingY) / (p.cellH + p.spacingY));
  if (cols < 1 || rows < 1) {
    return { rects: [], error: '单元格尺寸或偏移过大，图中放不下一个完整单元格。' };
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      rects.push({
        x: p.offsetX + c * (p.cellW + p.spacingX),
        y: p.offsetY + r * (p.cellH + p.spacingY),
        w: p.cellW, h: p.cellH, row: r, col: c,
      });
    }
  }
  const usedW = p.offsetX + cols * p.cellW + (cols - 1) * p.spacingX;
  const usedH = p.offsetY + rows * p.cellH + (rows - 1) * p.spacingY;
  return { rects, cols, rows, leftoverX: W - usedW, leftoverY: H - usedH, error: '' };
}

function isFullyTransparent(canvas) {
  const { width, height } = canvas;
  const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 0) return false;
  }
  return true;
}

function updateSplitSummary() {
  const summary = $('split-summary');
  const badge = $('preview-badge');
  $('do-split').disabled = !state.source;
  if (!state.source) {
    summary.textContent = '先上传一张图片，这里会显示预计生成的帧数与尺寸。';
    summary.classList.remove('warn');
    badge.textContent = '未载入图片';
    return;
  }
  badge.textContent = `${state.source.width} × ${state.source.height} px`;
  const { rects, cols, rows, leftoverX, leftoverY, error } = computeRects();
  if (error) {
    summary.textContent = error;
    summary.classList.add('warn');
    return;
  }
  summary.classList.remove('warn');
  const first = rects[0];
  const uniform = rects.every((r) => r.w === first.w && r.h === first.h);
  let text = `将生成 ${rects.length} 帧（${cols} 列 × ${rows} 行），每帧${uniform ? '' : '约'} ${first.w} × ${first.h} px。`;
  if (state.splitMode === 'size' && (leftoverX > 0 || leftoverY > 0)) {
    text += `右侧剩余 ${leftoverX}px、底部剩余 ${leftoverY}px 不足一个完整单元格，将被忽略。`;
  }
  if (!splitParams().keepEmpty) text += '完全透明的空白帧会被跳过。';
  summary.textContent = text;
}

function drawSourcePreview() {
  const canvas = $('source-canvas');
  const empty = $('source-empty');
  if (!state.source) {
    canvas.width = 0; canvas.height = 0;
    canvas.style.display = 'none';
    empty.style.display = '';
    return;
  }
  empty.style.display = 'none';
  canvas.style.display = '';
  const { width: W, height: H } = state.source;
  const scale = Math.min(1, 1600 / Math.max(W, H));
  canvas.width = Math.max(1, Math.round(W * scale));
  canvas.height = Math.max(1, Math.round(H * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = scale >= 1 ? false : true;
  ctx.drawImage(state.source.canvas, 0, 0, canvas.width, canvas.height);

  const { rects } = computeRects();
  if (!rects.length) return;
  ctx.save();
  ctx.lineWidth = Math.max(1, 1.4 / Math.max(scale, 0.2) * scale);
  rects.forEach((rect, i) => {
    const x = rect.x * scale; const y = rect.y * scale;
    const w = rect.w * scale; const h = rect.h * scale;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(124,108,255,0.10)' : 'rgba(34,211,238,0.10)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(34,211,238,0.95)';
    ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
    if (w >= 30 && h >= 22) {
      const label = String(i + 1);
      ctx.font = `700 ${Math.min(15, Math.max(11, h * 0.28))}px system-ui, sans-serif`;
      const tw = ctx.measureText(label).width + 10;
      ctx.fillStyle = 'rgba(10,15,30,0.78)';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x + 4, y + 4, tw, 19, 6);
      else ctx.rect(x + 4, y + 4, tw, 19);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + 9, y + 14);
    }
  });
  ctx.restore();
}

function refreshSplitPreview() {
  updateSplitSummary();
  drawSourcePreview();
}

function setSourceCanvas(canvas, name) {
  state.source = { canvas, name, width: canvas.width, height: canvas.height };
  $('source-info').hidden = false;
  $('source-name').textContent = name;
  $('source-size').textContent = `${canvas.width} × ${canvas.height} px`;
  refreshSplitPreview();
}

async function setSourceFromFile(file) {
  const canvas = await fileToCanvas(file);
  setSourceCanvas(canvas, file.name || '粘贴的图片');
  performSplit({ replace: true, silentConfirm: true });
}

async function performSplit({ replace = false, silentConfirm = false } = {}) {
  if (!state.source) { toast('先上传一张源图片', true); return; }
  const { rects, cols, error } = computeRects();
  if (error || !rects.length) { toast(error || '当前参数无法分割', true); return; }
  state.lastSplitCols = cols;
  if (!silentConfirm && state.frames.length) {
    const choice = await confirmDialog({
      title: '重新分割？',
      message: '重新分割将替换当前帧列表，包括手动排序和外部添加的帧。',
      confirmText: '重新分割',
    });
    if (choice !== 'confirm') return;
  }
  const p = splitParams();
  const baseName = safeFilename(state.source.name, 'sprite');
  const frames = [];
  rects.forEach((rect, i) => {
    const canvas = makeCanvas(rect.w, rect.h);
    canvas.getContext('2d').drawImage(
      state.source.canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h,
    );
    if (!p.keepEmpty && isFullyTransparent(canvas)) return;
    frames.push({
      id: uid(),
      name: `${baseName}-${String(i + 1).padStart(2, '0')}`,
      canvas,
      origin: 'split',
    });
  });
  if (replace || true) state.frames = frames;
  state.selectedFrameId = frames.length ? frames[0].id : null;
  resetPlayer(0);
  renderFrames();
  const skipped = rects.length - frames.length;
  toast(`已生成 ${frames.length} 帧${skipped ? `，跳过 ${skipped} 个空白帧` : ''}`);
}

/* ---------------- 列表渲染（帧 / 合并图片共用） ---------------- */
function thumbCanvas(source) {
  const scale = Math.min(1, 260 / Math.max(source.width, source.height));
  const canvas = makeCanvas(source.width * scale, source.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function renderList({ gridEl, emptyEl, items, selectedId, playingIndex = -1, onSelect, onMove, onDuplicate, onDelete, onDownload, onReorder, onView, onToggleDisabled }) {
  gridEl.innerHTML = '';
  emptyEl.style.display = items.length ? 'none' : '';
  items.forEach((item, index) => {
    const card = document.createElement('article');
    card.className = 'frame-card'
      + (item.id === selectedId ? ' selected' : '')
      + (index === playingIndex ? ' playing' : '')
      + (item.disabled ? ' disabled-frame' : '');
    card.dataset.id = item.id;
    card.title = '点击选中，拖动右上角把手排序';
    card.innerHTML = `
      <span class="frame-index">${index + 1}</span>
      <button class="drag-handle" type="button" aria-label="拖动排序" title="拖动排序">⠿</button>
      <div class="frame-thumb"><button class="view-btn" type="button" aria-label="查看大图" title="查看大图"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5M10.5 8v5M8 10.5h5"/></svg></button></div>
      <div class="frame-meta"><strong>${esc(item.name)}</strong><span>${item.canvas.width} × ${item.canvas.height} px${item.disabled ? ' · 已禁用' : ''}</span></div>
      <div class="frame-actions">
        <button type="button" data-act="left" aria-label="向前移动" ${index === 0 ? 'disabled' : ''}>←</button>
        <button type="button" data-act="right" aria-label="向后移动" ${index === items.length - 1 ? 'disabled' : ''}>→</button>
        <button type="button" data-act="dup" aria-label="复制一份" title="复制一份">⧉</button>
        <button type="button" data-act="down" aria-label="下载" title="下载 PNG">↓</button>
        ${onToggleDisabled ? `<button type="button" data-act="toggle" class="${item.disabled ? 'is-disabled' : ''}" aria-label="${item.disabled ? '启用此帧' : '禁用此帧'}" title="${item.disabled ? '启用此帧' : '禁用此帧（播放时跳过）'}">${item.disabled ? '◉' : '⊘'}</button>` : ''}
        <button type="button" data-act="del" class="danger" aria-label="删除" title="删除">✕</button>
      </div>`;
    card.querySelector('.frame-thumb').appendChild(thumbCanvas(item.canvas));
    card.querySelector('.view-btn').addEventListener('click', (event) => {
      event.stopPropagation();
      if (onView) onView(item.id);
    });
    card.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      onSelect(item.id === selectedId ? null : item.id);
    });
    card.querySelectorAll('.frame-actions button').forEach((btn) => {
      btn.addEventListener('click', async (event) => {
        event.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'left') onMove(item.id, -1);
        else if (act === 'right') onMove(item.id, 1);
        else if (act === 'dup') onDuplicate(item.id);
        else if (act === 'del') onDelete(item.id);
        else if (act === 'down' && onDownload) onDownload(item);
        else if (act === 'toggle' && onToggleDisabled) onToggleDisabled(item.id);
      });
    });
    attachDrag(card, gridEl, item.id, onReorder);
    gridEl.appendChild(card);
  });
}

/* 指针拖拽排序：鼠标与触摸通用，把手区域禁用页面滚动。 */
function attachDrag(card, gridEl, itemId, onReorder) {
  const handle = card.querySelector('.drag-handle');
  let startX = 0; let startY = 0; let dragging = false; let ghost = null; let dropIndex = null;

  const clearIndicators = () => {
    gridEl.querySelectorAll('.drop-before,.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
  };

  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    startX = event.clientX; startY = event.clientY;
    dragging = false; dropIndex = null;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  });

  const onPointerMove = (event) => {
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!dragging && Math.hypot(dx, dy) < 9) return;
    if (!dragging) {
      dragging = true;
      const rect = card.getBoundingClientRect();
      ghost = card.cloneNode(true);
      const ghostCanvas = ghost.querySelector('.frame-thumb canvas');
      const cardCanvas = card.querySelector('.frame-thumb canvas');
      if (ghostCanvas && cardCanvas) ghostCanvas.replaceWith(cloneCanvas(cardCanvas));
      ghost.classList.add('drag-ghost');
      ghost.style.width = `${rect.width}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      ghost.style.margin = '0';
      document.body.appendChild(ghost);
      card.classList.add('drag-source');
    }
    ghost.style.transform = `translate(${dx}px, ${dy}px) rotate(2deg) scale(1.02)`;
    clearIndicators();
    dropIndex = null;
    const cards = [...gridEl.querySelectorAll('.frame-card')];
    let best = null; let bestDist = Infinity;
    cards.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const dist = Math.hypot(event.clientX - cx, event.clientY - cy);
      if (dist < bestDist) { bestDist = dist; best = { el, i, cx, cy, r }; }
    });
    if (best) {
      const sameRow = Math.abs(event.clientY - best.cy) < best.r.height / 2;
      const after = sameRow ? event.clientX > best.cx : event.clientY > best.cy;
      dropIndex = best.i + (after ? 1 : 0);
      best.el.classList.add(after ? 'drop-after' : 'drop-before');
    }
  };

  const finish = () => {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    if (ghost) ghost.remove();
    ghost = null;
    card.classList.remove('drag-source');
    clearIndicators();
    if (dragging && dropIndex !== null) onReorder(itemId, dropIndex);
    dragging = false;
    dropIndex = null;
  };
}

function moveItem(list, id, delta) {
  const i = list.findIndex((item) => item.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return false;
  [list[i], list[j]] = [list[j], list[i]];
  return true;
}
function reorderItem(list, id, dropIndex) {
  const from = list.findIndex((item) => item.id === id);
  if (from < 0) return false;
  let to = dropIndex;
  if (to > from) to -= 1;
  to = Math.max(0, Math.min(list.length - 1, to));
  if (to === from) return false;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  return true;
}
function duplicateItem(list, id) {
  const i = list.findIndex((item) => item.id === id);
  if (i < 0) return null;
  const copy = {
    id: uid(),
    name: `${list[i].name}-副本`,
    canvas: cloneCanvas(list[i].canvas),
    origin: 'copy',
  };
  list.splice(i + 1, 0, copy);
  return copy;
}
function deleteItem(list, id) {
  const i = list.findIndex((item) => item.id === id);
  if (i < 0) return -1;
  list.splice(i, 1);
  return i;
}

function renderFrames() {
  $('frame-count').textContent = String(state.frames.length);
  const selIdx = selectedFrameIndex();
  $('selection-info').textContent = selIdx >= 0
    ? `已选中第 ${selIdx + 1} 帧，粘贴或添加的图片会插入到它后面`
    : '未选中帧，粘贴或添加的图片会落到最后';
  $('copy-frame').disabled = selIdx < 0;
  $('download-frame').disabled = selIdx < 0;
  $('download-zip').disabled = !state.frames.length;
  $('frames-to-merge').disabled = !state.frames.length;
  $('clear-frames').disabled = !state.frames.length;
  renderList({
    gridEl: $('frames-grid'),
    emptyEl: $('frames-empty'),
    items: state.frames,
    selectedId: state.selectedFrameId,
    playingIndex: enabledFrameIndices().includes(state.player.index) ? state.player.index : -1,
    onSelect: (id) => { state.selectedFrameId = id; renderFrames(); },
    onView: (id) => openLightbox('frames', id),
    onMove: (id, delta) => { if (moveItem(state.frames, id, delta)) { state.selectedFrameId = id; renderFrames(); drawStage(); } },
    onDuplicate: (id) => { const copy = duplicateItem(state.frames, id); if (copy) { state.selectedFrameId = copy.id; renderFrames(); drawStage(); } },
    onDelete: (id) => deleteFrame(id),
    onDownload: downloadItem,
    onReorder: (id, dropIndex) => { if (reorderItem(state.frames, id, dropIndex)) { state.selectedFrameId = id; renderFrames(); drawStage(); } },
    onToggleDisabled: (id) => toggleFrameDisabled(id),
  });
  updatePlayerUI();
}

function enabledFrameIndices() {
  return state.frames.map((f, i) => (f.disabled ? -1 : i)).filter((i) => i >= 0);
}
function toggleFrameDisabled(id) {
  const frame = state.frames.find((f) => f.id === id);
  if (!frame) return;
  frame.disabled = !frame.disabled;
  const enabled = enabledFrameIndices();
  if (!enabled.includes(state.player.index)) {
    state.player.index = enabled.length ? enabled[0] : 0;
    state.player.direction = 1;
  }
  if (enabled.length < 2) stopPlayer();
  renderFrames();
  drawStage();
}
function deleteFrame(id) {
  const idx = deleteItem(state.frames, id);
  if (idx < 0) return;
  if (state.selectedFrameId === id) {
    const next = state.frames[Math.min(idx, state.frames.length - 1)];
    state.selectedFrameId = next ? next.id : null;
  }
  if (state.player.index >= state.frames.length) state.player.index = Math.max(0, state.frames.length - 1);
  const enabled = enabledFrameIndices();
  if (enabled.length && !enabled.includes(state.player.index)) state.player.index = enabled[0];
  if (enabled.length < 2) stopPlayer();
  renderFrames();
  drawStage();
}

async function downloadItem(item) {
  try {
    downloadBlob(await canvasToBlob(item.canvas), `${safeFilename(item.name, 'frame')}.png`);
  } catch (err) { toast(err.message, true); }
}

/* ---------------- 播放器 ---------------- */
function resetPlayer(index = 0) {
  stopPlayer();
  state.player.index = index;
  state.player.direction = 1;
  drawStage();
}
function drawStage() {
  const canvas = $('stage-canvas');
  const empty = $('stage-empty');
  canvas.classList.toggle('pixelated', $('pixelated').checked);
  if (!enabledFrameIndices().length) {
    canvas.width = 320; canvas.height = 240;
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    empty.style.display = '';
    updatePlayerUI();
    return;
  }
  empty.style.display = 'none';
  const maxW = Math.max(...state.frames.map((f) => f.canvas.width));
  const maxH = Math.max(...state.frames.map((f) => f.canvas.height));
  if (canvas.width !== maxW || canvas.height !== maxH) {
    canvas.width = maxW; canvas.height = maxH;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, maxW, maxH);
  ctx.imageSmoothingEnabled = !$('pixelated').checked;
  const enabled = enabledFrameIndices();
  if (!enabled.includes(state.player.index)) state.player.index = enabled[0];
  const frame = state.frames[state.player.index];
  ctx.drawImage(frame.canvas, (maxW - frame.canvas.width) / 2, (maxH - frame.canvas.height) / 2);
  updatePlayerUI();
}
function updatePlayerUI() {
  const enabled = enabledFrameIndices();
  const pos = enabled.indexOf(state.player.index);
  $('play-position').textContent = enabled.length ? `${pos + 1} / ${enabled.length}` : '0 / 0';
  $('play-toggle').disabled = enabled.length < 2;
  $('play-prev').disabled = enabled.length < 2;
  $('play-next').disabled = enabled.length < 2;
  $('play-toggle').textContent = state.player.playing ? '❚❚ 暂停' : '▶ 播放';
}
function highlightPlaying() {
  const cards = $('frames-grid').querySelectorAll('.frame-card');
  cards.forEach((card, i) => card.classList.toggle('playing', i === state.player.index && !state.frames[i].disabled));
}
function advancePlayer(step = 1) {
  const enabled = enabledFrameIndices();
  const n = enabled.length;
  if (!n) return;
  let pos = enabled.indexOf(state.player.index);
  if (pos < 0) pos = 0;
  if ($('pingpong').checked && n > 1) {
    let next = pos + state.player.direction * step;
    if (next >= n) { state.player.direction = -1; next = n - 2; }
    if (next < 0) { state.player.direction = 1; next = 1; }
    pos = Math.max(0, Math.min(n - 1, next));
  } else {
    let next = pos + step;
    if (next >= n) {
      if ($('loop').checked) next = 0;
      else { next = n - 1; stopPlayer(); }
    }
    if (next < 0) next = $('loop').checked ? n - 1 : 0;
    pos = next;
  }
  state.player.index = enabled[pos];
  drawStage();
  highlightPlaying();
}
function playerTick(time) {
  if (!state.player.playing) return;
  const fps = clampInt($('fps').value, 1, 60, 12);
  if (!state.player.lastTime) state.player.lastTime = time;
  if (time - state.player.lastTime >= 1000 / fps) {
    state.player.lastTime = time;
    advancePlayer(1);
    if (!state.player.playing) return;
  }
  state.player.raf = requestAnimationFrame(playerTick);
}
function startPlayer() {
  const enabled = enabledFrameIndices();
  if (enabled.length < 2) return;
  if (!enabled.includes(state.player.index)) state.player.index = enabled[0];
  if (!$('loop').checked && !$('pingpong').checked && state.player.index >= enabled[enabled.length - 1]) {
    state.player.index = enabled[0];
  }
  state.player.playing = true;
  state.player.lastTime = 0;
  updatePlayerUI();
  state.player.raf = requestAnimationFrame(playerTick);
}
function stopPlayer() {
  state.player.playing = false;
  if (state.player.raf) cancelAnimationFrame(state.player.raf);
  state.player.raf = 0;
  updatePlayerUI();
}

/* ---------------- 复制 / 粘贴 ---------------- */
async function copyItemToClipboard(item) {
  state.internalClipboard = { name: item.name, canvas: cloneCanvas(item.canvas) };
  try {
    if (!navigator.clipboard || !window.ClipboardItem) throw new Error('unsupported');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': canvasToBlob(item.canvas) })]);
    toast('已复制到剪贴板，可粘贴到其他应用，或在本页 Ctrl+V 插入');
  } catch (_) {
    toast('已复制到页面内剪贴板，在本页按 Ctrl+V 即可插入（浏览器未允许写入系统剪贴板）');
  }
}

async function insertExternalItems(items, target) {
  if (!items.length) return;
  if (target === 'merge') {
    insertAfterSelected(state.mergeItems, state.selectedMergeId, items);
    state.selectedMergeId = items[items.length - 1].id;
    renderMerge();
  } else if (target === 'video') {
    insertAfterSelected(state.videoFrames, state.selectedVideoFrameId, items);
    state.selectedVideoFrameId = items[items.length - 1].id;
    renderVideoFrames();
  } else {
    insertAfterSelected(state.frames, state.selectedFrameId, items);
    state.selectedFrameId = items[items.length - 1].id;
    renderFrames();
    drawStage();
  }
  toast(`已插入 ${items.length} 张图片`);
}

async function pasteFromClipboardButton(target) {
  try {
    if (!navigator.clipboard || !navigator.clipboard.read) throw new Error('unsupported');
    const clipboardItems = await Promise.race([
      navigator.clipboard.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
    ]);
    const files = [];
    for (const item of clipboardItems) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) {
        const blob = await item.getType(type);
        files.push(new File([blob], '粘贴的图片.png', { type }));
      }
    }
    if (!files.length) throw new Error('empty');
    const items = await filesToItems(files, 'paste');
    if (target === 'split' && !state.source && !state.frames.length && items.length === 1) {
      setSourceCanvas(items[0].canvas, '粘贴的图片.png');
      performSplit({ replace: true, silentConfirm: true });
      return;
    }
    await insertExternalItems(items, target);
  } catch (_) {
    if (state.internalClipboard) {
      await insertExternalItems([{
        id: uid(),
        name: state.internalClipboard.name,
        canvas: cloneCanvas(state.internalClipboard.canvas),
        origin: 'paste',
      }], target);
    } else {
      toast('浏览器未允许读取剪贴板，请直接按 Ctrl+V 粘贴', true);
    }
  }
}

async function handlePasteEvent(event) {
  const target = state.tab; // split | merge | video
  const files = [...(event.clipboardData ? event.clipboardData.files : [])]
    .filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    event.preventDefault();
    try {
      const items = await filesToItems(files, 'paste');
      if (target === 'split' && !state.source && !state.frames.length && items.length === 1) {
        // 还没有源图片时，粘贴的第一张图作为源图片并自动分割。
        setSourceCanvas(items[0].canvas, '粘贴的图片.png');
        performSplit({ replace: true, silentConfirm: true });
        return;
      }
      await insertExternalItems(items, target);
    } catch (err) {
      toast(err.message || '粘贴失败', true);
    }
    return;
  }
  const text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
  if (!text && state.internalClipboard) {
    event.preventDefault();
    await insertExternalItems([{
      id: uid(),
      name: state.internalClipboard.name,
      canvas: cloneCanvas(state.internalClipboard.canvas),
      origin: 'paste',
    }], target);
  }
}

/* ---------------- ZIP（store 模式，无需外部库） ---------------- */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}
async function makeZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = new Uint8Array(await entry.blob.arrayBuffer());
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 文件名
    local.setUint16(8, 0, true);      // store
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, dosTime, true);
    cen.setUint16(14, dosDate, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

async function downloadAllFramesZip(items = state.frames, zipName = 'frames.zip') {
  if (!items.length) return;
  try {
    toast('正在打包 ZIP…');
    const entries = [];
    for (let i = 0; i < items.length; i++) {
      const frame = items[i];
      entries.push({
        name: `${String(i + 1).padStart(3, '0')}-${safeFilename(frame.name, 'frame')}.png`,
        blob: await canvasToBlob(frame.canvas),
      });
    }
    downloadBlob(await makeZip(entries), zipName);
    toast(`已打包 ${entries.length} 帧`);
  } catch (err) {
    toast(err.message || '打包失败', true);
  }
}

/* ---------------- 合并 ---------------- */
function mergeParams() {
  return {
    cols: clampInt($('merge-cols').value, 1, 200, 4),
    rowsInput: clampInt($('merge-rows').value, 0, 200, 0),
    cellWInput: clampInt($('merge-cell-w').value, 0, 100000, 0),
    cellHInput: clampInt($('merge-cell-h').value, 0, 100000, 0),
    spacingX: clampInt($('merge-spacing-x').value, 0, 100000, 0),
    spacingY: clampInt($('merge-spacing-y').value, 0, 100000, 0),
    padding: clampInt($('merge-padding').value, 0, 100000, 0),
    fit: $('merge-fit').value,
    transparent: $('merge-transparent').checked,
    bg: $('merge-bg').value,
  };
}

function mergeLayout() {
  const items = state.mergeItems;
  if (!items.length) return null;
  const p = mergeParams();
  const autoRows = Math.ceil(items.length / p.cols);
  const rows = Math.max(p.rowsInput || autoRows, autoRows);
  const cellW = p.cellWInput || Math.max(...items.map((i) => i.canvas.width));
  const cellH = p.cellHInput || Math.max(...items.map((i) => i.canvas.height));
  const width = p.padding * 2 + p.cols * cellW + (p.cols - 1) * p.spacingX;
  const height = p.padding * 2 + rows * cellH + (rows - 1) * p.spacingY;
  return { ...p, rows, cellW, cellH, width, height };
}

function renderMergedCanvas() {
  const layout = mergeLayout();
  if (!layout) return null;
  if (layout.width > 16384 || layout.height > 16384 || layout.width * layout.height > 100_000_000) {
    throw new Error(`合并结果 ${layout.width} × ${layout.height} 过大，请减小单元格尺寸或列数`);
  }
  const canvas = makeCanvas(layout.width, layout.height);
  const ctx = canvas.getContext('2d');
  if (!layout.transparent) {
    ctx.fillStyle = layout.bg;
    ctx.fillRect(0, 0, layout.width, layout.height);
  }
  state.mergeItems.forEach((item, index) => {
    const col = index % layout.cols;
    const row = Math.floor(index / layout.cols);
    const cellX = layout.padding + col * (layout.cellW + layout.spacingX);
    const cellY = layout.padding + row * (layout.cellH + layout.spacingY);
    const iw = item.canvas.width;
    const ih = item.canvas.height;
    let dw; let dh;
    if (layout.fit === 'stretch') {
      dw = layout.cellW; dh = layout.cellH;
    } else if (layout.fit === 'original') {
      dw = iw; dh = ih;
    } else {
      const scale = layout.fit === 'cover'
        ? Math.max(layout.cellW / iw, layout.cellH / ih)
        : Math.min(layout.cellW / iw, layout.cellH / ih);
      dw = iw * scale; dh = ih * scale;
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(cellX, cellY, layout.cellW, layout.cellH);
    ctx.clip();
    ctx.drawImage(item.canvas, cellX + (layout.cellW - dw) / 2, cellY + (layout.cellH - dh) / 2, dw, dh);
    ctx.restore();
  });
  return canvas;
}

function renderMerge() {
  $('merge-count').textContent = String(state.mergeItems.length);
  const selIdx = selectedMergeIndex();
  $('merge-selection-info').textContent = selIdx >= 0
    ? `已选中第 ${selIdx + 1} 张，粘贴或添加的图片会插入到它后面`
    : '未选中图片，粘贴或添加的图片会落到最后';
  $('clear-merge').disabled = !state.mergeItems.length;
  $('download-merge').disabled = !state.mergeItems.length;
  $('merge-to-split').disabled = !state.mergeItems.length;
  $('merge-bg').disabled = $('merge-transparent').checked;

  renderList({
    gridEl: $('merge-grid'),
    emptyEl: $('merge-list-empty'),
    items: state.mergeItems,
    selectedId: state.selectedMergeId,
    onSelect: (id) => { state.selectedMergeId = id; renderMerge(); },
    onView: (id) => openLightbox('merge', id),
    onMove: (id, delta) => { if (moveItem(state.mergeItems, id, delta)) { state.selectedMergeId = id; renderMerge(); } },
    onDuplicate: (id) => { const copy = duplicateItem(state.mergeItems, id); if (copy) { state.selectedMergeId = copy.id; renderMerge(); } },
    onDelete: (id) => {
      const idx = deleteItem(state.mergeItems, id);
      if (state.selectedMergeId === id) {
        const next = state.mergeItems[Math.min(idx, state.mergeItems.length - 1)];
        state.selectedMergeId = next ? next.id : null;
      }
      renderMerge();
    },
    onDownload: downloadItem,
    onReorder: (id, dropIndex) => { if (reorderItem(state.mergeItems, id, dropIndex)) { state.selectedMergeId = id; renderMerge(); } },
  });

  const summary = $('merge-summary');
  const badge = $('merge-badge');
  const canvas = $('merge-canvas');
  const empty = $('merge-empty');
  if (!state.mergeItems.length) {
    summary.textContent = '添加图片后，这里会显示合并结果的尺寸。';
    summary.classList.remove('warn');
    badge.textContent = '未添加图片';
    canvas.width = 0; canvas.height = 0;
    canvas.style.display = 'none';
    empty.style.display = '';
    return;
  }
  const layout = mergeLayout();
  badge.textContent = `${layout.width} × ${layout.height} px`;
  summary.classList.remove('warn');
  summary.textContent = `${state.mergeItems.length} 张图片 · ${layout.cols} 列 × ${layout.rows} 行 · 单元格 ${layout.cellW} × ${layout.cellH} px · 结果 ${layout.width} × ${layout.height} px。`;
  try {
    const merged = renderMergedCanvas();
    empty.style.display = 'none';
    canvas.style.display = '';
    const scale = Math.min(1, 1600 / Math.max(merged.width, merged.height));
    canvas.width = Math.max(1, Math.round(merged.width * scale));
    canvas.height = Math.max(1, Math.round(merged.height * scale));
    canvas.getContext('2d').drawImage(merged, 0, 0, canvas.width, canvas.height);
  } catch (err) {
    summary.textContent = err.message;
    summary.classList.add('warn');
  }
}

/* ---------------- 页签 ---------------- */
function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.tab').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  ['split', 'merge', 'video'].forEach((name) => {
    $(`panel-${name}`).hidden = tab !== name;
    $(`panel-${name}`).classList.toggle('active', tab === name);
  });
  if (tab === 'merge') renderMerge();
  else if (tab === 'video') { renderVideoFrames(); updateVideoSummary(); }
  else { refreshSplitPreview(); drawStage(); }
}

/* ---------------- 事件绑定 ---------------- */
function bindDropzone(el, onFiles, kind = 'image') {
  el.addEventListener('click', () => onFiles(null));
  el.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onFiles(null); }
  });
  ['dragenter', 'dragover'].forEach((name) => el.addEventListener(name, (event) => {
    event.preventDefault();
    el.classList.add('drag-over');
  }));
  ['dragleave', 'drop'].forEach((name) => el.addEventListener(name, (event) => {
    event.preventDefault();
    el.classList.remove('drag-over');
  }));
  el.addEventListener('drop', (event) => {
    const files = [...event.dataTransfer.files].filter((f) => f.type.startsWith(`${kind}/`));
    if (files.length) onFiles(files);
    else toast(kind === 'video' ? '拖入的文件里没有视频' : '拖入的文件里没有图片', true);
  });
}

function init() {
  $('modal-confirm').addEventListener('click', () => closeModal('confirm'));
  $('modal-cancel').addEventListener('click', () => closeModal('cancel'));
  $('modal-extra').addEventListener('click', () => closeModal('extra'));
  $('modal-backdrop').addEventListener('click', (event) => {
    if (event.target === $('modal-backdrop')) closeModal('cancel');
  });
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  /* 分割：源图片 */
  bindDropzone($('source-drop'), async (files) => {
    if (!files) { $('source-input').click(); return; }
    try {
      await setSourceFromFile(files[0]);
      if (files.length > 1) await insertExternalItems(await filesToItems(files.slice(1), 'upload'), 'split');
    } catch (err) { toast(err.message, true); }
  });
  $('source-input').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try { await setSourceFromFile(file); } catch (err) { toast(err.message, true); }
  });
  $('source-remove').addEventListener('click', () => {
    state.source = null;
    $('source-info').hidden = true;
    refreshSplitPreview();
    toast('已移除源图片，帧列表保留不变');
  });
  /* 整个页面拖放：分割页签设为源图片（多张时其余插入帧列表），合并页签全部加入合并。 */
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', async (event) => {
    event.preventDefault();
    if (event.target.closest('.dropzone')) return; // dropzone 自己处理
    const videoFile = [...event.dataTransfer.files].find((f) => f.type.startsWith('video/'));
    if (videoFile) { loadVideoFile(videoFile); return; }
    const files = [...event.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    try {
      if (state.tab === 'merge' || state.tab === 'video') {
        await insertExternalItems(await filesToItems(files, 'upload'), state.tab);
      } else if (event.target.closest('.frames-card')) {
        await insertExternalItems(await filesToItems(files, 'upload'), 'split');
      } else if (!state.source) {
        await setSourceFromFile(files[0]);
        if (files.length > 1) await insertExternalItems(await filesToItems(files.slice(1), 'upload'), 'split');
      } else {
        await insertExternalItems(await filesToItems(files, 'upload'), 'split');
      }
    } catch (err) { toast(err.message, true); }
  });

  /* 分割：参数 */
  const setMode = (mode) => {
    state.splitMode = mode;
    $('mode-count').classList.toggle('active', mode === 'count');
    $('mode-size').classList.toggle('active', mode === 'size');
    $('count-fields').hidden = mode !== 'count';
    $('size-fields').hidden = mode !== 'size';
    refreshSplitPreview();
  };
  $('mode-count').addEventListener('click', () => setMode('count'));
  $('mode-size').addEventListener('click', () => setMode('size'));
  ['split-cols', 'split-rows', 'cell-w', 'cell-h', 'offset-x', 'offset-y', 'spacing-x', 'spacing-y', 'keep-empty']
    .forEach((id) => $(id).addEventListener('input', refreshSplitPreview));
  $('do-split').addEventListener('click', () => performSplit());
  $('reset-split').addEventListener('click', () => {
    $('split-cols').value = 4; $('split-rows').value = 1;
    $('cell-w').value = 128; $('cell-h').value = 128;
    $('offset-x').value = 0; $('offset-y').value = 0;
    $('spacing-x').value = 0; $('spacing-y').value = 0;
    $('keep-empty').checked = true;
    setMode('count');
    toast('分割参数已重置');
  });

  /* 分割：帧工具栏 */
  $('add-frames').addEventListener('click', () => $('frames-input').click());
  $('frames-input').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    try { await insertExternalItems(await filesToItems(files, 'upload'), 'split'); }
    catch (err) { toast(err.message, true); }
  });
  $('paste-frames').addEventListener('click', () => pasteFromClipboardButton('split'));
  $('copy-frame').addEventListener('click', () => {
    const frame = state.frames[selectedFrameIndex()];
    if (frame) copyItemToClipboard(frame);
  });
  $('download-frame').addEventListener('click', () => {
    const frame = state.frames[selectedFrameIndex()];
    if (frame) downloadItem(frame);
  });
  $('download-zip').addEventListener('click', () => downloadAllFramesZip());
  $('clear-frames').addEventListener('click', async () => {
    const choice = await confirmDialog({ title: '清空全部帧？', message: '帧列表将被清空，源图片保留不变。', confirmText: '清空' });
    if (choice !== 'confirm') return;
    state.frames = [];
    state.selectedFrameId = null;
    resetPlayer(0);
    renderFrames();
  });
  $('frames-to-merge').addEventListener('click', async () => {
    if (!state.frames.length) return;
    const copies = state.frames.map((frame) => ({
      id: uid(), name: frame.name, canvas: cloneCanvas(frame.canvas), origin: 'split',
    }));
    if (state.mergeItems.length) {
      const choice = await confirmDialog({
        title: '发送到合并',
        message: '合并列表已有图片，要用当前帧替换，还是追加到选中图片后面（未选中则落到最后）？',
        confirmText: '替换',
        extraText: '追加',
      });
      if (choice === 'cancel') return;
      if (choice === 'extra') insertAfterSelected(state.mergeItems, state.selectedMergeId, copies);
      else state.mergeItems = copies;
    } else {
      state.mergeItems = copies;
    }
    state.selectedMergeId = copies[copies.length - 1].id;
    if (state.lastSplitCols) {
      $('merge-cols').value = Math.min(state.lastSplitCols, copies.length);
      $('merge-rows').value = 0;
    }
    switchTab('merge');
    toast(`已把 ${copies.length} 帧发送到合并`);
  });

  /* 播放器 */
  $('play-toggle').addEventListener('click', () => {
    if (state.player.playing) stopPlayer(); else startPlayer();
  });
  $('play-prev').addEventListener('click', () => { stopPlayer(); advancePlayer(-1); });
  $('play-next').addEventListener('click', () => { stopPlayer(); advancePlayer(1); });
  $('fps').addEventListener('input', () => { $('fps-output').textContent = `${$('fps').value} FPS`; });
  $('pixelated').addEventListener('change', drawStage);
  $('stage-bg').addEventListener('change', (event) => {
    const stage = $('stage');
    stage.classList.remove('checker', 'dark', 'light');
    stage.classList.add(event.target.value);
  });

  /* 合并 */
  bindDropzone($('merge-drop'), async (files) => {
    if (!files) { $('merge-input').click(); return; }
    try { await insertExternalItems(await filesToItems(files, 'upload'), 'merge'); }
    catch (err) { toast(err.message, true); }
  });
  $('merge-input').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    try { await insertExternalItems(await filesToItems(files, 'upload'), 'merge'); }
    catch (err) { toast(err.message, true); }
  });
  $('paste-merge').addEventListener('click', () => pasteFromClipboardButton('merge'));
  $('clear-merge').addEventListener('click', async () => {
    const choice = await confirmDialog({ title: '清空合并列表？', message: '合并列表中的图片将被全部移除。', confirmText: '清空' });
    if (choice !== 'confirm') return;
    state.mergeItems = [];
    state.selectedMergeId = null;
    renderMerge();
  });
  ['merge-cols', 'merge-rows', 'merge-cell-w', 'merge-cell-h', 'merge-spacing-x',
    'merge-spacing-y', 'merge-padding', 'merge-fit', 'merge-transparent', 'merge-bg']
    .forEach((id) => $(id).addEventListener('input', renderMerge));
  $('download-merge').addEventListener('click', async () => {
    try {
      const merged = renderMergedCanvas();
      if (!merged) return;
      downloadBlob(await canvasToBlob(merged), 'merged.png');
      toast('合并图已下载');
    } catch (err) { toast(err.message, true); }
  });
  $('merge-to-split').addEventListener('click', () => {
    try {
      const merged = renderMergedCanvas();
      if (!merged) return;
      setSourceCanvas(merged, 'merged.png（来自合并）');
      switchTab('split');
      toast('合并图已设为源图片，调整参数后执行分割');
    } catch (err) { toast(err.message, true); }
  });

  /* 全局粘贴与快捷键 */
  window.addEventListener('paste', handlePasteEvent);
  window.addEventListener('keydown', (event) => {
    if (!$('lightbox').hidden) {
      if (event.key === 'Escape') closeLightbox();
      else if (event.key === 'ArrowLeft') stepLightbox(-1);
      else if (event.key === 'ArrowRight') stepLightbox(1);
      return;
    }
    if (!$('modal-backdrop').hidden) {
      if (event.key === 'Escape') closeModal('cancel');
      return;
    }
    const tag = (event.target.tagName || '').toLowerCase();
    const editing = tag === 'input' || tag === 'select' || tag === 'textarea' || event.target.isContentEditable;
    if (editing) return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === 'c') {
      const item = state.tab === 'merge'
        ? state.mergeItems[selectedMergeIndex()]
        : state.tab === 'video'
          ? state.videoFrames[selectedVideoFrameIndex()]
          : state.frames[selectedFrameIndex()];
      if (item) { event.preventDefault(); copyItemToClipboard(item); }
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (state.tab === 'merge' && state.selectedMergeId) {
        event.preventDefault();
        const idx = deleteItem(state.mergeItems, state.selectedMergeId);
        const next = state.mergeItems[Math.min(idx, state.mergeItems.length - 1)];
        state.selectedMergeId = next ? next.id : null;
        renderMerge();
      } else if (state.tab === 'video' && state.selectedVideoFrameId) {
        event.preventDefault();
        const idx = deleteItem(state.videoFrames, state.selectedVideoFrameId);
        const next = state.videoFrames[Math.min(idx, state.videoFrames.length - 1)];
        state.selectedVideoFrameId = next ? next.id : null;
        renderVideoFrames();
      } else if (state.tab === 'split' && state.selectedFrameId) {
        event.preventDefault();
        deleteFrame(state.selectedFrameId);
      }
      return;
    }
    if (state.tab === 'split' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      if (!state.frames.length) return;
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -1 : 1;
      const current = selectedFrameIndex();
      const next = current < 0
        ? (delta > 0 ? 0 : state.frames.length - 1)
        : Math.max(0, Math.min(state.frames.length - 1, current + delta));
      state.selectedFrameId = state.frames[next].id;
      state.player.index = next;
      renderFrames();
      drawStage();
    }
    if (state.tab === 'video' && state.video) {
      if (event.key.toLowerCase() === 'm') { event.preventDefault(); addMarker(); return; }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        stepVideo((event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1 : 1 / videoFps()));
        return;
      }
      if (event.key === ' ' && !event.target.closest('button')) {
        event.preventDefault();
        toggleVideoPlay();
        return;
      }
    }
    if (event.key === ' ' && state.tab === 'split' && state.frames.length > 1
      && !event.target.closest('button')) {
      event.preventDefault();
      if (state.player.playing) stopPlayer(); else startPlayer();
    }
  });

  bindVideo();
  bindLightbox();
  refreshSplitPreview();
  renderFrames();
  renderMerge();
  renderVideoFrames();
  updateVideoSummary();
  drawStage();
}


/* ---------------- 视频抽帧 ---------------- */
const videoEl = () => $('video-el');
const videoFps = () => clampFloat($('v-fps').value, 1, 240, 30);
const fmtTime = (t) => `${Number(t || 0).toFixed(2)}s`;

function loadVideoFile(file) {
  if (!file) return;
  const el = videoEl();
  if (state.video && state.video.url) URL.revokeObjectURL(state.video.url);
  const url = URL.createObjectURL(file);
  state.video = { url, name: file.name || '视频', duration: 0, width: 0, height: 0 };
  state.markers = [];
  el.src = url;
  el.load();
  document.querySelector('.video-stage').classList.add('has-video');
  $('video-info').hidden = false;
  $('video-name').textContent = state.video.name;
  $('video-meta').textContent = '读取中…';
  switchTab('video');
  renderMarkers();
  updateVideoSummary();
}

function removeVideo() {
  const el = videoEl();
  el.pause();
  el.removeAttribute('src');
  el.load();
  if (state.video && state.video.url) URL.revokeObjectURL(state.video.url);
  state.video = null;
  state.markers = [];
  document.querySelector('.video-stage').classList.remove('has-video');
  $('video-info').hidden = true;
  $('video-badge').textContent = '未载入视频';
  renderMarkers();
  updateVideoUI();
  updateVideoSummary();
  toast('已移除视频，抽帧结果保留不变');
}

function videoParams() {
  return {
    interval: clampFloat($('v-interval').value, 0.01, 3600, 0.5),
    offsetSec: clampFloat($('v-offset-sec').value, 0, 86400, 0),
    step: clampInt($('v-step').value, 1, 100000, 12),
    offsetFrame: clampInt($('v-offset-frame').value, 0, 1000000, 0),
    fps: videoFps(),
    end: clampFloat($('v-end').value, 0, 86400, 0),
    max: clampInt($('v-max').value, 1, 600, 120),
    outWidth: clampInt($('v-out-width').value, 0, 16384, 0),
  };
}

/* 固定间隔的时间点列表。偏移决定第一帧，步长/间隔决定节奏，不再单独设间距。 */
function videoExtractTimes() {
  if (!state.video || !state.video.duration || !Number.isFinite(state.video.duration)) {
    return { times: [], error: '' };
  }
  const p = videoParams();
  const duration = state.video.duration;
  const end = p.end > 0 ? Math.min(p.end, duration) : duration;
  const times = [];
  if (state.videoMode === 'time') {
    for (let t = p.offsetSec; t < duration && t <= end + 1e-6; t += p.interval) {
      times.push(Math.round(t * 1000) / 1000);
      if (times.length > p.max) break;
    }
  } else {
    for (let f = p.offsetFrame; ; f += p.step) {
      const t = f / p.fps;
      if (t >= duration || t > end + 1e-6) break;
      times.push(Math.round(t * 1000) / 1000);
      if (times.length > p.max) break;
    }
  }
  const truncated = times.length > p.max;
  return { times: times.slice(0, p.max), truncated, error: '' };
}

function updateVideoSummary() {
  const summary = $('video-summary');
  $('do-extract').disabled = !state.video || state.extracting;
  if (!state.video) {
    summary.textContent = '先选择一个视频，这里会显示预计抽取的帧数与时间点。';
    summary.classList.remove('warn');
    return;
  }
  if (!state.video.duration) {
    summary.textContent = '正在读取视频信息…';
    summary.classList.remove('warn');
    return;
  }
  const { times, truncated } = videoExtractTimes();
  if (!times.length) {
    summary.textContent = '当前参数下没有可抽取的时间点，请检查偏移和结束时间。';
    summary.classList.add('warn');
    return;
  }
  summary.classList.toggle('warn', truncated);
  const preview = times.slice(0, 4).map(fmtTime).join('、');
  summary.textContent = `将抽取 ${times.length} 帧，时间点 ${preview}${times.length > 4 ? ' …' : ''}，最后一帧 ${fmtTime(times[times.length - 1])}。`
    + (truncated ? '已达到最大帧数上限，后面的帧不会抽取。' : '');
}

function updateVideoUI() {
  const el = videoEl();
  const has = Boolean(state.video);
  ['v-play', 'v-prev-frame', 'v-next-frame', 'mark-frame', 'capture-frame'].forEach((id) => {
    $(id).disabled = !has;
  });
  $('v-play').textContent = el.paused ? '▶ 播放' : '❚❚ 暂停';
  const duration = state.video ? state.video.duration : 0;
  $('v-time').textContent = `${(el.currentTime || 0).toFixed(2)} / ${(duration || 0).toFixed(2)}s`;
  const pct = duration ? Math.min(100, (el.currentTime / duration) * 100) : 0;
  $('timeline-playhead').style.left = `${pct}%`;
}

function toggleVideoPlay() {
  const el = videoEl();
  if (!state.video) return;
  if (el.paused) el.play().catch(() => toast('浏览器未能播放该视频', true));
  else el.pause();
}

function stepVideo(deltaSeconds) {
  const el = videoEl();
  if (!state.video) return;
  el.pause();
  const duration = state.video.duration || el.duration || 0;
  el.currentTime = Math.max(0, Math.min(duration ? duration - 0.001 : 0, el.currentTime + deltaSeconds));
}

/* 手动标记 */
function addMarker() {
  if (!state.video) return;
  const t = Math.round(videoEl().currentTime * 1000) / 1000;
  if (state.markers.some((m) => Math.abs(m - t) < 0.01)) {
    toast(`已在 ${fmtTime(t)} 附近标记过`);
    return;
  }
  state.markers.push(t);
  state.markers.sort((a, b) => a - b);
  renderMarkers();
  toast(`已标记 ${fmtTime(t)}，共 ${state.markers.length} 个标记`);
}

function renderMarkers() {
  const list = $('marker-list');
  const bar = $('timeline-markers');
  list.innerHTML = '';
  bar.innerHTML = '';
  $('marker-empty').style.display = state.markers.length ? 'none' : '';
  $('extract-marked').disabled = !state.markers.length || state.extracting;
  $('clear-markers').disabled = !state.markers.length;
  const duration = state.video ? state.video.duration : 0;
  state.markers.forEach((t, i) => {
    const chip = document.createElement('span');
    chip.className = 'marker-chip';
    chip.innerHTML = `<span>⚑ ${i + 1} · ${fmtTime(t)}</span><button type="button" aria-label="删除标记">✕</button>`;
    chip.addEventListener('click', () => { videoEl().pause(); videoEl().currentTime = t; });
    chip.querySelector('button').addEventListener('click', (event) => {
      event.stopPropagation();
      state.markers.splice(i, 1);
      renderMarkers();
    });
    list.appendChild(chip);
    if (duration) {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = 'timeline-marker';
      dot.style.left = `${Math.min(100, (t / duration) * 100)}%`;
      dot.title = fmtTime(t);
      dot.setAttribute('aria-label', `标记 ${fmtTime(t)}`);
      dot.addEventListener('click', (event) => {
        event.stopPropagation();
        videoEl().pause();
        videoEl().currentTime = t;
      });
      bar.appendChild(dot);
    }
  });
}

/* 抽帧执行 */
function seekVideoTo(time) {
  const el = videoEl();
  return new Promise((resolve) => {
    if (Math.abs(el.currentTime - time) < 0.001 && el.readyState >= 2) { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener('seeked', finish);
      // 等一帧呈现，确保画布抓到的是 seek 后的画面
      requestAnimationFrame(() => resolve());
    };
    el.addEventListener('seeked', finish);
    el.currentTime = time;
    setTimeout(finish, 5000);
  });
}

function captureVideoCanvas() {
  const el = videoEl();
  const p = videoParams();
  const vw = el.videoWidth;
  const vh = el.videoHeight;
  if (!vw || !vh) throw new Error('视频画面尚未就绪');
  const width = p.outWidth > 0 ? p.outWidth : vw;
  const height = Math.max(1, Math.round(width * vh / vw));
  const canvas = makeCanvas(width, height);
  canvas.getContext('2d').drawImage(el, 0, 0, width, height);
  return canvas;
}

async function extractTimes(times, label) {
  if (!state.video || state.extracting) return;
  if (!times.length) { toast('没有可抽取的时间点', true); return; }
  let append = false;
  if (state.videoFrames.length) {
    const choice = await confirmDialog({
      title: label,
      message: `抽帧结果已有 ${state.videoFrames.length} 帧，要用新抽取的 ${times.length} 帧替换，还是追加到现有结果后面？`,
      confirmText: '替换',
      extraText: '追加',
    });
    if (choice === 'cancel') return;
    append = choice === 'extra';
  }
  const el = videoEl();
  const wasPlaying = !el.paused;
  const restoreTime = el.currentTime;
  el.pause();
  state.extracting = true;
  state.extractCancelled = false;
  $('extract-progress').hidden = false;
  $('cancel-extract').hidden = false;
  $('do-extract').disabled = true;
  $('extract-marked').disabled = true;
  const base = safeFilename(state.video.name, 'video');
  const results = [];
  try {
    for (let i = 0; i < times.length; i++) {
      if (state.extractCancelled) break;
      const t = times[i];
      const seekTarget = state.video.duration
        ? Math.min(t, Math.max(0, state.video.duration - 0.01)) : t;
      await seekVideoTo(seekTarget);
      results.push({
        id: uid(),
        name: `${base}-${t.toFixed(2)}s`,
        canvas: captureVideoCanvas(),
        origin: 'video',
      });
      $('extract-progress-bar').style.width = `${Math.round(((i + 1) / times.length) * 100)}%`;
    }
  } catch (err) {
    toast(err.message || '抽帧失败', true);
  } finally {
    state.extracting = false;
    $('extract-progress').hidden = true;
    $('extract-progress-bar').style.width = '0';
    $('cancel-extract').hidden = true;
    updateVideoSummary();
    renderMarkers();
    await seekVideoTo(restoreTime);
    if (wasPlaying) el.play().catch(() => {});
    updateVideoUI();
  }
  if (!results.length) return;
  if (append) state.videoFrames.push(...results);
  else state.videoFrames = results;
  state.selectedVideoFrameId = results[results.length - 1].id;
  renderVideoFrames();
  toast(state.extractCancelled
    ? `已取消，保留已抽取的 ${results.length} 帧`
    : `已抽取 ${results.length} 帧`);
}

function renderVideoFrames() {
  $('vframe-count').textContent = String(state.videoFrames.length);
  const selIdx = selectedVideoFrameIndex();
  $('v-selection-info').textContent = selIdx >= 0
    ? `已选中第 ${selIdx + 1} 帧，粘贴的图片会插入到它后面`
    : '抽出的帧可排序、复制，再发送到分割帧列表或合并';
  $('v-copy').disabled = selIdx < 0;
  $('v-to-split').disabled = !state.videoFrames.length;
  $('v-to-merge').disabled = !state.videoFrames.length;
  $('v-download-zip').disabled = !state.videoFrames.length;
  $('v-clear').disabled = !state.videoFrames.length;
  renderList({
    gridEl: $('vframes-grid'),
    emptyEl: $('vframes-empty'),
    items: state.videoFrames,
    selectedId: state.selectedVideoFrameId,
    onSelect: (id) => { state.selectedVideoFrameId = id; renderVideoFrames(); },
    onView: (id) => openLightbox('video', id),
    onMove: (id, delta) => { if (moveItem(state.videoFrames, id, delta)) { state.selectedVideoFrameId = id; renderVideoFrames(); } },
    onDuplicate: (id) => { const copy = duplicateItem(state.videoFrames, id); if (copy) { state.selectedVideoFrameId = copy.id; renderVideoFrames(); } },
    onDelete: (id) => {
      const idx = deleteItem(state.videoFrames, id);
      if (state.selectedVideoFrameId === id) {
        const next = state.videoFrames[Math.min(idx, state.videoFrames.length - 1)];
        state.selectedVideoFrameId = next ? next.id : null;
      }
      renderVideoFrames();
    },
    onDownload: downloadItem,
    onReorder: (id, dropIndex) => { if (reorderItem(state.videoFrames, id, dropIndex)) { state.selectedVideoFrameId = id; renderVideoFrames(); } },
  });
}

/* 播放时用 requestVideoFrameCallback 估算帧率（用户手动改过则不再覆盖） */
function watchVideoFps() {
  const el = videoEl();
  if (!el.requestVideoFrameCallback) return;
  let last = null;
  const onFrame = (now, metadata) => {
    if (last && metadata.mediaTime > last.mediaTime + 0.4) {
      const fps = (metadata.presentedFrames - last.presentedFrames)
        / (metadata.mediaTime - last.mediaTime);
      if (fps > 1 && fps < 300 && !$('v-fps').dataset.touched) {
        $('v-fps').value = Math.round(fps * 100) / 100;
        if (state.videoMode === 'frame') updateVideoSummary();
      }
      last = metadata;
    } else if (!last) {
      last = metadata;
    }
    el.requestVideoFrameCallback(onFrame);
  };
  el.requestVideoFrameCallback(onFrame);
}

function bindVideo() {
  const el = videoEl();
  bindDropzone($('video-drop'), (files) => {
    if (!files) { $('video-input').click(); return; }
    loadVideoFile(files[0]);
  }, 'video');
  $('video-input').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) loadVideoFile(file);
  });
  $('video-remove').addEventListener('click', removeVideo);

  el.addEventListener('loadedmetadata', () => {
    if (!state.video) return;
    state.video.duration = el.duration;
    state.video.width = el.videoWidth;
    state.video.height = el.videoHeight;
    $('video-meta').textContent = `${el.videoWidth} × ${el.videoHeight} · ${fmtTime(el.duration)}`;
    $('video-badge').textContent = `${el.videoWidth} × ${el.videoHeight} · ${fmtTime(el.duration)}`;
    renderMarkers();
    updateVideoUI();
    updateVideoSummary();
  });
  el.addEventListener('error', () => {
    if (state.video) toast('浏览器无法解码这个视频，可换 MP4（H.264）或 WebM 再试', true);
  });
  ['timeupdate', 'play', 'pause', 'seeked', 'ended'].forEach((name) => {
    el.addEventListener(name, updateVideoUI);
  });
  watchVideoFps();

  const setVideoMode = (mode) => {
    state.videoMode = mode;
    $('vmode-time').classList.toggle('active', mode === 'time');
    $('vmode-frame').classList.toggle('active', mode === 'frame');
    $('vtime-fields').hidden = mode !== 'time';
    $('vframe-fields').hidden = mode !== 'frame';
    updateVideoSummary();
  };
  $('vmode-time').addEventListener('click', () => setVideoMode('time'));
  $('vmode-frame').addEventListener('click', () => setVideoMode('frame'));
  ['v-interval', 'v-offset-sec', 'v-step', 'v-offset-frame', 'v-end', 'v-max', 'v-out-width']
    .forEach((id) => $(id).addEventListener('input', updateVideoSummary));
  $('v-fps').addEventListener('input', () => {
    $('v-fps').dataset.touched = '1';
    updateVideoSummary();
  });

  $('do-extract').addEventListener('click', () => {
    const { times } = videoExtractTimes();
    extractTimes(times, '固定间隔抽帧');
  });
  $('cancel-extract').addEventListener('click', () => { state.extractCancelled = true; });
  $('mark-frame').addEventListener('click', addMarker);
  $('capture-frame').addEventListener('click', () => {
    if (!state.video) return;
    try {
      const t = el.currentTime;
      const item = {
        id: uid(),
        name: `${safeFilename(state.video.name, 'video')}-${t.toFixed(2)}s`,
        canvas: captureVideoCanvas(),
        origin: 'video',
      };
      insertAfterSelected(state.videoFrames, state.selectedVideoFrameId, [item]);
      state.selectedVideoFrameId = item.id;
      renderVideoFrames();
      toast(`已截取 ${fmtTime(t)} 的画面`);
    } catch (err) { toast(err.message, true); }
  });
  $('extract-marked').addEventListener('click', () => extractTimes([...state.markers], '抽取标记帧'));
  $('clear-markers').addEventListener('click', () => {
    state.markers = [];
    renderMarkers();
  });

  $('v-play').addEventListener('click', toggleVideoPlay);
  $('v-prev-frame').addEventListener('click', () => stepVideo(-1 / videoFps()));
  $('v-next-frame').addEventListener('click', () => stepVideo(1 / videoFps()));
  $('v-speed').addEventListener('change', (event) => { el.playbackRate = Number(event.target.value); });
  $('timeline').addEventListener('click', (event) => {
    if (!state.video || !state.video.duration) return;
    const rect = $('timeline').getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    el.currentTime = ratio * state.video.duration;
  });

  $('v-copy').addEventListener('click', () => {
    const frame = state.videoFrames[selectedVideoFrameIndex()];
    if (frame) copyItemToClipboard(frame);
  });
  $('v-download-zip').addEventListener('click', () => downloadAllFramesZip(state.videoFrames, 'video-frames.zip'));
  $('v-clear').addEventListener('click', async () => {
    const choice = await confirmDialog({ title: '清空抽帧结果？', message: '抽出的帧将被全部移除，视频和标记保留不变。', confirmText: '清空' });
    if (choice !== 'confirm') return;
    state.videoFrames = [];
    state.selectedVideoFrameId = null;
    renderVideoFrames();
  });
  $('v-to-split').addEventListener('click', () => {
    if (!state.videoFrames.length) return;
    const copies = state.videoFrames.map((frame) => ({
      id: uid(), name: frame.name, canvas: cloneCanvas(frame.canvas), origin: 'video',
    }));
    insertAfterSelected(state.frames, state.selectedFrameId, copies);
    state.selectedFrameId = copies[copies.length - 1].id;
    switchTab('split');
    renderFrames();
    drawStage();
    toast(`已把 ${copies.length} 帧加入帧列表，可排序和播放`);
  });
  $('v-to-merge').addEventListener('click', async () => {
    if (!state.videoFrames.length) return;
    const copies = state.videoFrames.map((frame) => ({
      id: uid(), name: frame.name, canvas: cloneCanvas(frame.canvas), origin: 'video',
    }));
    if (state.mergeItems.length) {
      const choice = await confirmDialog({
        title: '发送到合并',
        message: '合并列表已有图片，要用抽出的帧替换，还是追加到选中图片后面（未选中则落到最后）？',
        confirmText: '替换',
        extraText: '追加',
      });
      if (choice === 'cancel') return;
      if (choice === 'extra') insertAfterSelected(state.mergeItems, state.selectedMergeId, copies);
      else state.mergeItems = copies;
    } else {
      state.mergeItems = copies;
    }
    state.selectedMergeId = copies[copies.length - 1].id;
    switchTab('merge');
    toast(`已把 ${copies.length} 帧发送到合并`);
  });
}


/* ---------------- 查看大图 ---------------- */
function lightboxContext() {
  if (state.lightbox.listKey === 'merge') {
    return {
      items: state.mergeItems,
      select: (id) => { state.selectedMergeId = id; },
      render: renderMerge,
    };
  }
  if (state.lightbox.listKey === 'video') {
    return {
      items: state.videoFrames,
      select: (id) => { state.selectedVideoFrameId = id; },
      render: renderVideoFrames,
    };
  }
  return {
    items: state.frames,
    select: (id, index) => {
      state.selectedFrameId = id;
      state.player.index = index;
    },
    render: () => { renderFrames(); drawStage(); },
  };
}

function openLightbox(listKey, itemId) {
  state.lightbox.listKey = listKey;
  const { items } = lightboxContext();
  const index = items.findIndex((item) => item.id === itemId);
  if (index < 0) return;
  state.lightbox.index = index;
  state.lightbox.zoom100 = false;
  $('lightbox').hidden = false;
  renderLightbox();
  $('lightbox-close').focus();
}

function closeLightbox() {
  $('lightbox').hidden = true;
  $('lightbox-stage').innerHTML = '';
}

function stepLightbox(delta) {
  const { items } = lightboxContext();
  if (!items.length) { closeLightbox(); return; }
  state.lightbox.index = (state.lightbox.index + delta + items.length) % items.length;
  state.lightbox.zoom100 = false;
  renderLightbox();
}

function renderLightbox() {
  const ctx = lightboxContext();
  const item = ctx.items[state.lightbox.index];
  if (!item) { closeLightbox(); return; }
  ctx.select(item.id, state.lightbox.index);
  ctx.render();
  const stage = $('lightbox-stage');
  stage.innerHTML = '';
  stage.classList.toggle('zoom100', state.lightbox.zoom100);
  const canvas = cloneCanvas(item.canvas);
  canvas.title = state.lightbox.zoom100 ? '点击恢复适配屏幕' : '点击查看原始大小';
  stage.appendChild(canvas);
  $('lightbox-info').textContent =
    `${state.lightbox.index + 1} / ${ctx.items.length} · ${item.name} · ${item.canvas.width} × ${item.canvas.height} px`;
  $('lightbox-prev').disabled = ctx.items.length < 2;
  $('lightbox-next').disabled = ctx.items.length < 2;
}

function bindLightbox() {
  $('lightbox-close').addEventListener('click', closeLightbox);
  $('lightbox-prev').addEventListener('click', () => stepLightbox(-1));
  $('lightbox-next').addEventListener('click', () => stepLightbox(1));
  $('lightbox').addEventListener('click', (event) => {
    if (event.target === $('lightbox') || event.target === $('lightbox-stage')) closeLightbox();
  });
  let startX = null;
  let swiped = false;
  const stage = $('lightbox-stage');
  stage.addEventListener('pointerdown', (event) => { startX = event.clientX; swiped = false; });
  stage.addEventListener('pointerup', (event) => {
    if (startX === null) return;
    const dx = event.clientX - startX;
    startX = null;
    if (Math.abs(dx) > 50) {
      swiped = true;
      stepLightbox(dx < 0 ? 1 : -1);
    }
  });
  stage.addEventListener('click', (event) => {
    if (swiped) { swiped = false; return; }
    if (event.target.tagName === 'CANVAS') {
      state.lightbox.zoom100 = !state.lightbox.zoom100;
      renderLightbox();
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
