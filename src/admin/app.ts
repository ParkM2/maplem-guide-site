// 글쓰기 화면: 로그인, 글 목록, 편집기, 분류 관리
import { Editor, Extension, Node as TNode, mergeAttributes } from '@tiptap/core';
import { Plugin, NodeSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import { TextStyle, FontSize, Color, BackgroundColor } from '@tiptap/extension-text-style';
import TextAlign from '@tiptap/extension-text-align';
import Image from '@tiptap/extension-image';
import { TableKit, TableCell, TableHeader } from '@tiptap/extension-table';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { Placeholder } from '@tiptap/extensions';
import { openImageEditor } from './image-editor';
import { loadStats } from './stats';
import { loadBoard, setupNotice } from './board';
import { clearBackup, loadBackup, saveBackup } from './backup';

// 예전에 마크다운으로 쓴 글은 HTML로 바꿔서 편집기에 넣습니다 (사이트와 같은 모양).
function toHtml(body: string) {
  const t = (body || '').trim();
  if (!t || t.startsWith('<')) return t;
  return micromark(t, { allowDangerousHtml: true, extensions: [gfm()], htmlExtensions: [gfmHtml()] });
}

// 표 칸 배경색: style로 저장해서 사이트에서도 그대로 보이게 합니다.
const cellBg = {
  backgroundColor: {
    default: null,
    parseHTML: (el: HTMLElement) => el.style.backgroundColor || null,
    renderHTML: (attrs: Record<string, any>) => (attrs.backgroundColor ? { style: `background-color: ${attrs.backgroundColor}` } : {}),
  },
};
const ColorCell = TableCell.extend({ addAttributes() { return { ...this.parent?.(), ...cellBg }; } });
const ColorHeader = TableHeader.extend({ addAttributes() { return { ...this.parent?.(), ...cellBg }; } });
const CELL_BGS = ['', 'rgba(250, 82, 82, 0.22)', 'rgba(253, 126, 20, 0.22)', 'rgba(250, 176, 5, 0.25)', 'rgba(64, 192, 87, 0.22)', 'rgba(34, 139, 230, 0.22)', 'rgba(121, 80, 242, 0.22)', 'rgba(134, 142, 150, 0.25)'];

// 사진: 크기(%)와 정렬을 style로 저장해서 사이트에서도 그대로 보이게 합니다.
const SizedImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (el) => (el.style.width?.endsWith('%') ? el.style.width : null),
        renderHTML: () => ({}),
      },
      align: { default: null, parseHTML: (el) => el.getAttribute('data-align'), renderHTML: () => ({}) },
      // 가로/세로 비율: 나란히 놓을 때 높이를 맞추는 데 씁니다.
      ratio: { default: null, parseHTML: (el) => Number(el.getAttribute('data-ratio')) || null, renderHTML: () => ({}) },
    };
  },
  renderHTML({ node, HTMLAttributes }) {
    const { width, align, ratio } = node.attrs;
    let style = width ? `width: ${width};` : '';
    if (ratio) style += ` --r: ${ratio};`;
    if (align === 'center') style += ' margin-left: auto; margin-right: auto;';
    if (align === 'right') style += ' margin-left: auto; margin-right: 0;';
    return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { style: style.trim() || null, 'data-align': align, 'data-ratio': ratio })];
  },
});

// 사진 나란히 놓기: <div class="img-row"> 안에 사진 2~4장. 한 장만 남으면 줄을 풀어 보통 사진으로 돌립니다.
const ROW_MAX = 4;
const ImageRow = TNode.create({
  name: 'imageRow',
  group: 'block',
  content: 'image+',
  parseHTML: () => [{ tag: 'div.img-row' }],
  renderHTML: () => ['div', { class: 'img-row' }, 0],
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction: (trs, _old, state) => {
          if (!trs.some((t) => t.docChanged)) return null;
          const lonely: { pos: number; size: number; child: any }[] = [];
          state.doc.descendants((node, pos) => {
            if (node.type.name === 'imageRow') {
              if (node.childCount === 1) lonely.push({ pos, size: node.nodeSize, child: node.firstChild });
              return false;
            }
            return true;
          });
          if (!lonely.length) return null;
          const tr = state.tr;
          for (const l of lonely.reverse()) tr.replaceWith(l.pos, l.pos + l.size, l.child);
          return tr;
        },
      }),
    ];
  },
});

// 줄 간격, 문단 간격(문단 아래), 글자 간격
const Spacing = Extension.create({
  name: 'spacing',
  addGlobalAttributes() {
    return [
      {
        types: ['paragraph', 'heading'],
        attributes: {
          lineHeight: {
            default: null,
            parseHTML: (el) => el.style.lineHeight || null,
            renderHTML: (a) => (a.lineHeight ? { style: `line-height: ${a.lineHeight}` } : {}),
          },
          spaceAfter: {
            default: null,
            parseHTML: (el) => el.style.marginBottom || null,
            renderHTML: (a) => (a.spaceAfter ? { style: `margin-bottom: ${a.spaceAfter}` } : {}),
          },
        },
      },
      {
        types: ['textStyle'],
        attributes: {
          letterSpacing: {
            default: null,
            parseHTML: (el) => el.style.letterSpacing || null,
            renderHTML: (a) => (a.letterSpacing ? { style: `letter-spacing: ${a.letterSpacing}` } : {}),
          },
        },
      },
    ];
  },
});

type Category = { file?: string; name: string; slug: string; description?: string; order?: number };
type PostMeta = { file: string; data: Record<string, any> };

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const views = ['loading', 'login', 'setup', 'list', 'categories', 'stats', 'board', 'editor'] as const;
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

let categories: Category[] = [];
let posts: PostMeta[] = [];
let editor: Editor | null = null;
let current: { file: string | null; about?: boolean; draft?: boolean } = { file: null };
let dirty = false;

// ---------- 공통 ----------
function show(view: (typeof views)[number]) {
  for (const v of views) $(`#view-${v}`).hidden = v !== view;
  $('#wr-nav').hidden = view === 'login' || view === 'setup';
}

let toastTimer = 0;
function toast(msg: string, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', error);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), error ? 6000 : 3500);
}

// 처음 화면을 다 불러온 뒤에는, 로그인이 풀려도 화면을 바꾸지 않고 로그인 창을 띄운 뒤 같은 요청을 다시 합니다.
let booted = false;
async function api(path: string, init: RequestInit = {}, retried = false): Promise<any> {
  const res = await fetch(path, {
    ...init,
    headers: init.body ? { 'content-type': 'application/json' } : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    if (booted && !retried && path !== '/api/login') {
      if (await relogin()) return api(path, init, true);
      throw new Error('로그인하지 않아서 멈췄어요. 쓰던 글은 그대로 있어요. 다시 누르면 로그인 창이 떠요.');
    }
    show('login');
    throw new Error(data.error || '다시 로그인해 주세요.');
  }
  if (!res.ok) throw new Error(data.error || `오류가 났어요 (${res.status})`);
  return data;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---------- 로그인 ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $<HTMLInputElement>('#password').value }) });
    $<HTMLInputElement>('#password').value = '';
    // 2단계: Google 로그인 화면으로
    if (r.next) return void (location.href = r.next);
    await loadAll();
    booted = true;
    route();
  } catch (err) {
    toast((err as Error).message, true);
  }
});

// ---------- 다시 로그인 (쓰던 화면 위에 창으로) ----------
const RESUME = 'mgs_resume';
let reloginP: Promise<boolean> | null = null;
let leaving = false;
function relogin(): Promise<boolean> {
  reloginP ??= new Promise<boolean>((resolve) => {
    const dlg = $<HTMLDialogElement & HTMLElement>('#relogin');
    const form = $<HTMLFormElement>('#relogin-form');
    const pw = $<HTMLInputElement>('#relogin-pw');
    const err = $('#relogin-err');
    const ok = $<HTMLButtonElement>('#relogin-ok');
    err.hidden = true;
    pw.value = '';
    const done = (v: boolean) => {
      form.removeEventListener('submit', onSubmit);
      $('#relogin-cancel').removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      if (dlg.open) dlg.close();
      reloginP = null;
      resolve(v);
    };
    const onCancel = (e: Event) => {
      e.preventDefault();
      done(false);
    };
    const onSubmit = async (e: Event) => {
      e.preventDefault();
      ok.disabled = true;
      err.hidden = true;
      try {
        const res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ password: pw.value }),
        });
        const r = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(r.error || `오류가 났어요 (${res.status})`);
        if (r.next) {
          // Google 로그인을 거쳐야 할 때: 쓰던 글을 보관하고, 돌아오면 같은 화면에서 되살립니다.
          await backupNow();
          try {
            localStorage.setItem(RESUME, location.hash || '#list');
          } catch {
            /* 무시 */
          }
          leaving = true;
          location.href = r.next;
          return;
        }
        done(true);
      } catch (er) {
        err.textContent = (er as Error).message;
        err.hidden = false;
      } finally {
        ok.disabled = false;
      }
    };
    form.addEventListener('submit', onSubmit);
    $('#relogin-cancel').addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    backupNow();
    dlg.showModal();
    pw.focus();
  });
  return reloginP;
}

// 글쓰기 화면이 열려 있는 동안 10분마다 로그인을 연장하고, 풀렸으면 미리 로그인 창을 띄웁니다.
async function checkSession() {
  if (!booted || $('#view-editor').hidden || reloginP) return;
  try {
    const s = await (await fetch('/api/login', { cache: 'no-store', credentials: 'same-origin' })).json();
    if (s.configured && !s.loggedIn) relogin();
  } catch {
    /* 연결이 잠깐 끊긴 것: 다음에 다시 확인 */
  }
}
setInterval(checkSession, 10 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkSession();
  else backupNow();
});

$('#logout').addEventListener('click', async () => {
  await fetch('/api/login', { method: 'DELETE' });
  show('login');
});

// ---------- 목록 ----------
async function loadAll() {
  const [data] = await Promise.all([api('/api/posts'), loadKeywordDefaults()]);
  posts = data.posts;
  categories = (data.categories as Category[]).sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

const catName = (slug: string) => categories.find((c) => c.slug === slug)?.name ?? `(없는 분류: ${slug})`;

// 글별 조회수 (방문 통계가 연결돼 있을 때만). 목록을 열 때마다 새로 가져옵니다.
let postViews: Record<string, { total: number; today: number }> | null = null;
function viewText(slug: string) {
  if (!postViews) return '';
  const v = postViews[slug] ?? { total: 0, today: 0 };
  return ` · 조회 <b class="views">${v.total.toLocaleString()}</b>${v.today ? ` <span class="views-today">(오늘 +${v.today})</span>` : ''}`;
}
async function loadViews() {
  try {
    const r = await api('/api/views');
    postViews = r.configured ? r.views : null;
  } catch {
    postViews = null;
  }
  if (!$('#view-list').hidden && !orderDirty) renderList();
}

// 임시 저장 글은 30일 동안 보관을 권해요. 지나면 표시만 바뀌고 저절로 지워지지는 않아요.
function draftBadge(savedAt?: string) {
  const days = savedAt ? Math.floor((Date.now() - Date.parse(savedAt)) / 864e5) : null;
  const old = days != null && days >= 30;
  const when = days == null ? '' : days === 0 ? ' · 오늘' : ` · ${days}일 전`;
  return `<span class="badge${old ? ' old' : ''}">임시 저장${when}${old ? ' · 30일 지남' : ''}</span>`;
}

function renderList() {
  const sel = $<HTMLSelectElement>('#filter-cat');
  const keep = sel.value;
  sel.innerHTML = `<option value="">전체 분류</option>` + categories.map((c) => `<option value="${esc(c.slug)}">${esc(c.name)}</option>`).join('');
  sel.value = keep;
  const cat = sel.value;
  setOrderDirty(false);
  // 전체 분류: 임시 저장 글을 맨 위에, 그다음 발행한 글을 수정일 순으로
  // 분류를 고르면: 임시 저장 글 다음에 발행한 글을 사이트와 같은 순서로 (끌어서 순서 바꾸기)
  const byDate = (a: PostMeta, b: PostMeta) =>
    String(b.data.savedAt ?? b.data.updated ?? '').localeCompare(String(a.data.savedAt ?? a.data.updated ?? ''));
  const shown = posts
    .filter((p) => !cat || p.data.category === cat)
    .sort(
      (a, b) =>
        Number(Boolean(b.data.draft)) - Number(Boolean(a.data.draft)) ||
        (cat && !a.data.draft ? (Number(a.data.order ?? 100) - Number(b.data.order ?? 100)) : 0) ||
        byDate(a, b),
    );
  const sortable = Boolean(cat) && shown.filter((p) => !p.data.draft).length > 1;
  $('#order-hint').hidden = Boolean(cat);
  $('#post-list').classList.toggle('sortable', sortable);
  $('#post-list').innerHTML = shown.length
    ? shown
        .map(
          (p) => `<li${sortable && !p.data.draft ? ` data-file="${esc(p.file)}"` : ''}>${
            sortable ? (p.data.draft ? '<span class="drag off" title="임시 저장 글은 사이트에 보이지 않아 순서가 없어요"></span>' : '<span class="drag" title="끌어서 순서 바꾸기" aria-hidden="true">⠿</span>') : ''
          }<a href="#edit/${encodeURIComponent(p.file)}">
            <span><b>${esc(p.data.title)}</b>${p.data.draft ? draftBadge(p.data.savedAt) : ''}</span>
            <span class="meta">${esc(catName(p.data.category))} · ${esc(p.data.updated)}${viewText(p.data.slug)}</span></a></li>`,
        )
        .join('')
    : `<li class="hint" style="padding:16px 4px">아직 글이 없어요. 새 글 쓰기를 눌러 시작하세요.</li>`;
  orderBefore = currentOrder();
}
let orderBefore: string[] = [];
let orderDirty = false;
const currentOrder = () => Array.from(document.querySelectorAll<HTMLElement>('#post-list li[data-file]')).map((li) => li.dataset.file!);
function setOrderDirty(v: boolean) {
  orderDirty = v;
  $('#order-bar').hidden = !v;
}
$('#filter-cat').addEventListener('change', (e) => {
  if (orderDirty && !confirm('저장하지 않은 순서 변경이 있어요. 버리고 다른 분류로 갈까요?')) {
    (e.target as HTMLSelectElement).value = String(posts.find((p) => p.file === orderBefore[0])?.data.category ?? '');
    return;
  }
  renderList();
});

// 끌어서 순서 바꾸기 (마우스, 손가락 모두). 손잡이(⠿)를 잡고 위아래로 옮깁니다.
$('#post-list').addEventListener('pointerdown', (e) => {
  const handle = (e.target as HTMLElement).closest<HTMLElement>('.drag:not(.off)');
  if (!handle) return;
  const li = handle.closest('li')!;
  const list = li.parentElement!;
  e.preventDefault();
  li.classList.add('dragging');
  let scroll = 0;
  let lastY = e.clientY;
  const place = () => {
    const items = Array.from(list.querySelectorAll<HTMLElement>('li[data-file]:not(.dragging)'));
    const next = items.find((it) => {
      const r = it.getBoundingClientRect();
      return lastY < r.top + r.height / 2;
    });
    if (next) {
      if (li.nextElementSibling !== next) list.insertBefore(li, next);
    } else if (items.length && items[items.length - 1].nextElementSibling !== li) {
      items[items.length - 1].after(li);
    }
  };
  // 화면 가장자리로 끌면 저절로 스크롤
  const tick = () => {
    const edge = 60;
    const v = lastY < edge ? -(edge - lastY) / 4 : lastY > innerHeight - edge ? (lastY - (innerHeight - edge)) / 4 : 0;
    if (v) {
      scrollBy(0, v);
      place();
    }
    scroll = requestAnimationFrame(tick);
  };
  scroll = requestAnimationFrame(tick);
  const move = (ev: PointerEvent) => {
    lastY = ev.clientY;
    place();
  };
  const end = () => {
    cancelAnimationFrame(scroll);
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
    li.classList.remove('dragging');
    setOrderDirty(currentOrder().join() !== orderBefore.join());
  };
  // 줄을 옮기면 손잡이가 문서에서 잠깐 빠지므로, 움직임은 문서 전체에서 받습니다.
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
});
$('#order-cancel').addEventListener('click', renderList);
$('#order-save').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('#order-save');
  const category = $<HTMLSelectElement>('#filter-cat').value;
  btn.disabled = true;
  btn.textContent = '저장 중…';
  try {
    const res = await api('/api/posts-order', { method: 'POST', body: JSON.stringify({ category, files: currentOrder() }) });
    for (const p of posts) if (res.orders[p.file] !== undefined) p.data.order = res.orders[p.file];
    toast('순서를 저장했어요. 1~2분 뒤 사이트에 반영돼요.');
    renderList();
  } catch (err) {
    toast((err as Error).message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '순서 저장';
  }
});

// ---------- 분류 관리 ----------
let catDraft: Category[] = [];
function renderCats() {
  const count = (slug: string) => posts.filter((p) => p.data.category === slug).length;
  $('#cat-rows').innerHTML = catDraft
    .map(
      (c, i) => `<div class="cat-row" data-i="${i}">
        <input aria-label="분류 이름" data-k="name" value="${esc(c.name)}" placeholder="이름 (예: 내실)" />
        <input aria-label="주소" data-k="slug" value="${esc(c.slug)}" placeholder="주소 (예: naesil)" ${c.file ? 'readonly title="글이 연결돼 있어서 주소는 바꿀 수 없어요"' : ''} />
        <input aria-label="설명" class="desc" data-k="description" value="${esc(c.description)}" placeholder="설명 (선택)" />
        <div class="ops">
          <button type="button" data-op="up" title="위로" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" data-op="down" title="아래로" ${i === catDraft.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" data-op="del" class="danger" title="삭제">삭제${c.slug && count(c.slug) ? ` (글 ${count(c.slug)})` : ''}</button>
        </div></div>`,
    )
    .join('');
}
$('#cat-rows').addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  const i = Number(el.closest<HTMLElement>('.cat-row')!.dataset.i);
  (catDraft[i] as any)[el.dataset.k!] = el.value;
});
$('#cat-rows').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-op]');
  if (!btn) return;
  const i = Number(btn.closest<HTMLElement>('.cat-row')!.dataset.i);
  const op = btn.dataset.op;
  if (op === 'up') [catDraft[i - 1], catDraft[i]] = [catDraft[i], catDraft[i - 1]];
  if (op === 'down') [catDraft[i + 1], catDraft[i]] = [catDraft[i], catDraft[i + 1]];
  if (op === 'del') {
    const n = posts.filter((p) => p.data.category === catDraft[i].slug).length;
    if (n && btn.dataset.confirm !== '1') {
      btn.dataset.confirm = '1';
      btn.textContent = `글 ${n}개가 안 보이게 돼요. 한 번 더 누르면 삭제`;
      return;
    }
    catDraft.splice(i, 1);
  }
  renderCats();
});
$('#cat-add').addEventListener('click', () => {
  catDraft.push({ name: '', slug: '', description: '' });
  renderCats();
  ($('#cat-rows').lastElementChild?.querySelector('input') as HTMLInputElement | null)?.focus();
});
$('#cat-save').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('#cat-save');
  btn.disabled = true;
  try {
    await api('/api/categories', { method: 'POST', body: JSON.stringify({ categories: catDraft }) });
    toast('분류를 저장했어요. 1~2분 뒤 사이트 메뉴에 반영돼요.');
    await loadAll();
    catDraft = categories.map((c) => ({ ...c }));
    renderCats();
  } catch (err) {
    toast((err as Error).message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- 편집기 ----------
const COLORS = ['#000000', '#495057', '#868e96', '#c92a2a', '#e8590c', '#f08c00', '#2b8a3e', '#1971c2', '#5f3dc4', '#c2255c', '#0c8599', '#ffffff'];
const BGS = ['#fff3bf', '#ffe8cc', '#ffe3e3', '#d3f9d8', '#d0ebff', '#e5dbff', '#f1f3f5', '#ffec99', '#c3fae8', '#fcc2d7', '#dee2e6', '#212529'];

function buildPalette(id: string, colors: string[], apply: (c: string | null) => void) {
  const panel = $(`#pop-${id}`);
  panel.innerHTML =
    colors.map((c) => `<button type="button" class="sw" data-c="${c}" style="background:${c}" title="${c}"></button>`).join('') +
    `<label class="custom">직접 고르기 <input type="color" value="#1971c2" /></label>` +
    `<button type="button" class="none" data-c="">${id === 'color' ? '기본 색으로' : '배경 없애기'}</button>`;
  panel.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-c]');
    if (!b) return;
    apply(b.dataset.c || null);
    panel.hidden = true;
  });
  panel.querySelector('input')!.addEventListener('change', (e) => {
    apply((e.target as HTMLInputElement).value);
    panel.hidden = true;
  });
}

function makeEditor() {
  editor = new Editor({
    element: $('#editor'),
    extensions: [
      StarterKit.configure({ heading: { levels: [2, 3] }, link: { openOnClick: false, autolink: true } }),
      TextStyle,
      FontSize,
      Color,
      BackgroundColor,
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      SizedImage.configure({ allowBase64: true }),
      ImageRow,
      Spacing,
      TableKit.configure({ table: { resizable: true, cellMinWidth: 48 }, tableCell: false, tableHeader: false }),
      ColorCell,
      ColorHeader,
      Placeholder.configure({ placeholder: '본문을 입력하세요. 사진은 끌어다 놓거나 붙여넣어도 돼요.' }),
    ],
    editorProps: {
      handleDOMEvents: {
        dragover: (view, event) => {
          markDropTarget(view, event);
          return false;
        },
        dragleave: (view) => {
          clearDropMarks(view);
          return false;
        },
        dragend: (view) => {
          clearDropMarks(view);
          return false;
        },
      },
      handleDrop: (view, event, slice, moved) => {
        clearDropMarks(view);
        if (moved && dropBeside(view, event, slice)) {
          event.preventDefault();
          return true;
        }
        const files = [...(event.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return false;
        event.preventDefault();
        insertImages(files);
        return true;
      },
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return false;
        insertImages(files);
        return true;
      },
    },
    onUpdate: () => {
      dirty = true;
      updateToc();
    },
    onTransaction: updateToolbar,
  });

  buildPalette('color', COLORS, (c) => (c ? editor!.chain().focus().setColor(c).run() : editor!.chain().focus().unsetColor().run()));
  const cellRow = $('#cell-bgs');
  for (const c of CELL_BGS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw' + (c ? '' : ' none');
    b.title = c ? '칸 색' : '색 없음';
    if (c) b.style.background = c;
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => editor!.chain().focus().setCellAttribute('backgroundColor', c || null).run());
    cellRow.append(b);
  }
  buildPalette('bg', BGS, (c) =>
    c ? editor!.chain().focus().setBackgroundColor(c).run() : editor!.chain().focus().unsetBackgroundColor().run(),
  );
}

const commands: Record<string, () => void> = {
  image: () => $<HTMLInputElement>('#image-input').click(),
  quote: () => editor!.chain().focus().toggleBlockquote().run(),
  hr: () => editor!.chain().focus().setHorizontalRule().run(),
  table: () => editor!.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  link: () => {
    if (editor!.state.selection.empty && !editor!.isActive('link')) return toast('링크를 걸 글자를 먼저 드래그해서 골라 주세요.', true);
    const prev = editor!.getAttributes('link').href ?? '';
    const input = window.prompt ? window.prompt('링크 주소 (웹 주소, 이메일, 전화번호 가능 · 비우면 링크 해제)', prev) : null;
    if (input === null) return;
    if (!input) editor!.chain().focus().unsetLink().run();
    else editor!.chain().focus().extendMarkRange('link').setLink({ href: linkHref(input) }).run();
  },
  bold: () => editor!.chain().focus().toggleBold().run(),
  italic: () => editor!.chain().focus().toggleItalic().run(),
  underline: () => editor!.chain().focus().toggleUnderline().run(),
  strike: () => editor!.chain().focus().toggleStrike().run(),
  'align-left': () => editor!.chain().focus().setTextAlign('left').run(),
  'align-center': () => editor!.chain().focus().setTextAlign('center').run(),
  'align-right': () => editor!.chain().focus().setTextAlign('right').run(),
  'align-justify': () => editor!.chain().focus().setTextAlign('justify').run(),
  bullet: () => editor!.chain().focus().toggleBulletList().run(),
  ordered: () => editor!.chain().focus().toggleOrderedList().run(),
  undo: () => editor!.chain().focus().undo().run(),
  redo: () => editor!.chain().focus().redo().run(),
  clear: () => editor!.chain().focus().unsetAllMarks().unsetTextAlign().run(),
  'row-add': () => editor!.chain().focus().addRowAfter().run(),
  'col-add': () => editor!.chain().focus().addColumnAfter().run(),
  'row-del': () => editor!.chain().focus().deleteRow().run(),
  'col-del': () => editor!.chain().focus().deleteColumn().run(),
  'row-add-above': () => editor!.chain().focus().addRowBefore().run(),
  'col-add-left': () => editor!.chain().focus().addColumnBefore().run(),
  'cell-merge': () => editor!.chain().focus().mergeOrSplit().run(),
  'head-row': () => editor!.chain().focus().toggleHeaderRow().run(),
  'table-del': () => editor!.chain().focus().deleteTable().run(),
  'img-w25': () => setImage({ width: '25%' }),
  'img-w50': () => setImage({ width: '50%' }),
  'img-w75': () => setImage({ width: '75%' }),
  'img-w100': () => setImage({ width: null }),
  'img-left': () => setImage({ align: null }),
  'img-center': () => setImage({ align: 'center' }),
  'img-right': () => setImage({ align: 'right' }),
  'img-alt': () => {
    const alt = window.prompt('사진 설명 (사진이 안 보일 때와 검색에 쓰여요)', editor!.getAttributes('image').alt ?? '');
    if (alt !== null) setImage({ alt: alt.trim() || null });
  },
  'img-del': () => editor!.chain().focus().deleteSelection().run(),
  'img-join': () => joinWithNext(),
  'img-split': () => splitRow(false),
  'img-out': () => splitRow(true),
  'img-edit': async () => {
    const { src } = editor!.getAttributes('image');
    if (!src) return;
    const pos = editor!.state.selection.from;
    try {
      const edited = await openImageEditor(src);
      if (!edited) return;
      // 자르거나 돌리면 비율이 바뀌므로 다시 잽니다.
      const ratio = await ratioFromSrc(edited.src);
      editor!.chain().focus().setNodeSelection(pos).updateAttributes('image', { src: edited.src, ratio }).run();
      if (edited.split) {
        // 나누기: 두 번째 사진을 바로 다음에 넣습니다 (나란히 놓인 줄 안이면 그 줄 다음).
        const view = editor!.view;
        const $p = view.state.doc.resolve(pos);
        const node = view.state.doc.nodeAt(pos)!;
        const at = $p.parent.type.name === 'imageRow' ? $p.after() : pos + node.nodeSize;
        const alt = node.attrs.alt ? `${node.attrs.alt} (2)` : null;
        const img = view.state.schema.nodes.image.create({ src: edited.split, alt, ratio: await ratioFromSrc(edited.split) });
        view.dispatch(view.state.tr.insert(at, img).scrollIntoView());
        dirty = true;
        toast('사진을 두 장으로 나눴어요.');
      }
    } catch (err) {
      toast((err as Error).message, true);
    }
  },
};

// ---------- 사진 나란히 놓기 / 나누기 ----------
// 끌고 있는 사진을 다른 사진의 왼쪽 절반에 놓으면 왼쪽에, 오른쪽 절반에 놓으면 오른쪽에 나란히 붙습니다.
function imgAt(view: EditorView, event: DragEvent) {
  const el = (event.target as Element | null)?.closest?.('img');
  if (!el || !view.dom.contains(el)) return null;
  let pos = -1;
  view.state.doc.descendants((node, p) => {
    if (pos >= 0) return false;
    if (node.type.name === 'image' && view.nodeDOM(p) === el) pos = p;
    return true;
  });
  if (pos < 0) return null;
  const r = el.getBoundingClientRect();
  return { el, pos, side: (event.clientX < r.left + r.width / 2 ? 'left' : 'right') as 'left' | 'right' };
}
function draggedImagePos(view: EditorView) {
  const sel = view.state.selection;
  return sel instanceof NodeSelection && sel.node.type.name === 'image' ? sel.from : null;
}
function clearDropMarks(view: EditorView) {
  view.dom.querySelectorAll('img.drop-left, img.drop-right').forEach((i) => i.classList.remove('drop-left', 'drop-right'));
}
function markDropTarget(view: EditorView, event: DragEvent) {
  clearDropMarks(view);
  const from = draggedImagePos(view);
  const t = imgAt(view, event);
  if (from == null || !t || t.pos === from) return;
  t.el.classList.add(t.side === 'left' ? 'drop-left' : 'drop-right');
}
function dropBeside(view: EditorView, event: DragEvent, slice: any) {
  if (slice.content.childCount !== 1 || slice.content.firstChild.type.name !== 'image') return false;
  const from = draggedImagePos(view);
  const t = imgAt(view, event);
  if (from == null || !t || t.pos === from) return false;
  return placeBeside(view, from, t.pos, t.side);
}
const ratioOf = (view: EditorView, pos: number) => {
  const el = view.nodeDOM(pos) as HTMLImageElement | null;
  return el?.naturalWidth && el.naturalHeight ? Math.round((el.naturalWidth / el.naturalHeight) * 1000) / 1000 : null;
};
// from 위치의 사진을 target 사진의 왼쪽/오른쪽으로 옮겨 나란히 놓습니다.
function placeBeside(view: EditorView, from: number, target: number, side: 'left' | 'right') {
  const { state } = view;
  const moving = state.doc.nodeAt(from);
  const tNode = state.doc.nodeAt(target);
  if (!moving || !tNode) return false;
  const $t = state.doc.resolve(target);
  const inRow = $t.parent.type.name === 'imageRow';
  const sameRow = inRow && state.doc.resolve(from).parent === $t.parent;
  const count = inRow ? $t.parent.childCount + (sameRow ? 0 : 1) : 2;
  if (count > ROW_MAX) {
    toast(`한 줄에 사진은 ${ROW_MAX}장까지 놓을 수 있어요.`, true);
    return true;
  }
  const img = moving.type.create({ ...moving.attrs, ratio: moving.attrs.ratio ?? ratioOf(view, from) }, null, moving.marks);
  const tImg = tNode.type.create({ ...tNode.attrs, ratio: tNode.attrs.ratio ?? ratioOf(view, target) }, null, tNode.marks);
  const tr = state.tr;
  if (inRow) {
    tr.replaceWith(target, target + tNode.nodeSize, side === 'left' ? [img, tImg] : [tImg, img]);
  } else {
    const row = state.schema.nodes.imageRow.create(null, side === 'left' ? [img, tImg] : [tImg, img]);
    tr.replaceWith(target, target + tNode.nodeSize, row);
  }
  const a = tr.mapping.map(from, 1);
  const b = tr.mapping.map(from + moving.nodeSize, -1);
  if (b > a) tr.delete(a, b);
  view.dispatch(tr.scrollIntoView());
  dirty = true;
  return true;
}
// 고른 사진을 아래쪽 다음 사진(또는 나란히 놓인 사진 줄)과 나란히 붙입니다. (끌기 대신 버튼으로)
function joinWithNext() {
  const view = editor!.view;
  const from = draggedImagePos(view);
  if (from == null) return;
  const $f = view.state.doc.resolve(from);
  // 나란히 놓인 줄 안이면 그 줄 다음, 아니면 사진 다음부터 찾습니다.
  const inRow = $f.parent.type.name === 'imageRow';
  const parent = inRow ? $f.node($f.depth - 1) : $f.parent;
  let index = (inRow ? $f.index($f.depth - 1) : $f.index()) + 1;
  let pos = inRow ? $f.after() : from + view.state.doc.nodeAt(from)!.nodeSize;
  for (; index < parent.childCount; index++) {
    const n = parent.child(index);
    if (n.type.name === 'paragraph' && n.content.size === 0) {
      pos += n.nodeSize;
      continue;
    }
    if (n.type.name === 'image') return void placeBeside(view, pos, from, 'right');
    if (n.type.name === 'imageRow') return void placeBeside(view, from, pos + 1, 'left');
    break;
  }
  toast('바로 아래에 붙일 사진이 없어요. 사진을 끌어서 다른 사진 옆에 놓아도 돼요.', true);
}
// 나란히 놓인 줄을 풀어 사진을 세로로 하나씩 놓습니다.
function splitRow(onlySelected: boolean) {
  const view = editor!.view;
  const from = draggedImagePos(view);
  if (from == null) return;
  const $f = view.state.doc.resolve(from);
  if ($f.parent.type.name !== 'imageRow') return;
  const row = $f.parent;
  const rowPos = $f.before();
  const tr = view.state.tr;
  if (onlySelected) {
    const node = view.state.doc.nodeAt(from)!;
    tr.delete(from, from + node.nodeSize);
    const after = tr.mapping.map(rowPos + row.nodeSize);
    tr.insert(after, node);
  } else {
    const imgs: any[] = [];
    row.forEach((n) => imgs.push(n));
    tr.replaceWith(rowPos, rowPos + row.nodeSize, imgs);
  }
  view.dispatch(tr.scrollIntoView());
  dirty = true;
}

function ratioFromSrc(src: string): Promise<number | null> {
  return new Promise((resolve) => {
    const i = document.createElement('img');
    i.onload = () => resolve(i.naturalHeight ? Math.round((i.naturalWidth / i.naturalHeight) * 1000) / 1000 : null);
    i.onerror = () => resolve(null);
    i.src = src;
  });
}

function setImage(attrs: Record<string, unknown>) {
  editor!.chain().focus().updateAttributes('image', attrs).run();
}

// 줄 간격과 문단 간격은 고른 문단 전체에, 글자 간격은 고른 글자에 적용합니다.
function setBlock(attrs: Record<string, unknown>) {
  editor!.chain().focus().updateAttributes('paragraph', attrs).updateAttributes('heading', attrs).run();
}
$<HTMLSelectElement>('#sp-line').addEventListener('change', (e) => setBlock({ lineHeight: (e.target as HTMLSelectElement).value || null }));
$<HTMLSelectElement>('#sp-para').addEventListener('change', (e) => setBlock({ spaceAfter: (e.target as HTMLSelectElement).value || null }));
$<HTMLSelectElement>('#sp-letter').addEventListener('change', (e) => {
  const v = (e.target as HTMLSelectElement).value || null;
  editor!.chain().focus().setMark('textStyle', { letterSpacing: v }).removeEmptyTextStyle().run();
});
$<HTMLInputElement>('#img-range').addEventListener('input', (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  setImage({ width: v >= 100 ? null : `${v}%` });
});

// 도구 버튼을 눌러도 본문 선택 영역이 풀리지 않게 합니다.
document.querySelector('.ed-toolbar')!.addEventListener('mousedown', (e) => {
  const el = e.target as HTMLElement;
  if (el.closest('button') && !el.closest('.pop-panel .custom')) e.preventDefault();
});
document.querySelector('.ed-toolbar')!.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (!btn || !editor) return;
  if (btn.dataset.cmd) commands[btn.dataset.cmd]?.();
  if (btn.dataset.pop) {
    const panel = $(`#pop-${btn.dataset.pop}`);
    const open = panel.hidden;
    document.querySelectorAll<HTMLElement>('.pop-panel').forEach((p) => (p.hidden = true));
    panel.hidden = !open;
  }
});
document.addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest('.pop')) document.querySelectorAll<HTMLElement>('.pop-panel').forEach((p) => (p.hidden = true));
});

// 사이트처럼 소제목(제목 2, 제목 3)으로 목차를 미리 보여 줍니다. 소제목이 2개 이상일 때만 사이트에 나와요.
function updateToc() {
  const box = $('#ed-toc');
  const heads = [...document.querySelectorAll<HTMLElement>('#editor .ProseMirror > h2, #editor .ProseMirror > h3')].filter((h) => h.textContent!.trim());
  box.hidden = heads.length < 2;
  const ol = box.querySelector('ol')!;
  ol.replaceChildren(
    ...heads.map((h) => {
      const li = document.createElement('li');
      li.className = h.tagName === 'H3' ? 'd3' : 'd2';
      const a = document.createElement('a');
      a.href = '#';
      a.textContent = h.textContent!.trim();
      a.addEventListener('click', (e) => {
        e.preventDefault();
        h.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      li.append(a);
      return li;
    }),
  );
}

$<HTMLSelectElement>('#tb-block').addEventListener('change', (e) => {
  const v = (e.target as HTMLSelectElement).value;
  if (v === 'p') editor!.chain().focus().setParagraph().run();
  else editor!.chain().focus().setHeading({ level: v === 'h2' ? 2 : 3 }).run();
});
$<HTMLSelectElement>('#tb-size').addEventListener('change', (e) => {
  const v = (e.target as HTMLSelectElement).value;
  if (v) editor!.chain().focus().setFontSize(`${v}px`).run();
  else editor!.chain().focus().unsetFontSize().run();
});

function updateToolbar() {
  if (!editor) return;
  const on = (cmd: string, active: boolean) => document.querySelector(`[data-cmd="${cmd}"]`)?.classList.toggle('on', active);
  on('bold', editor.isActive('bold'));
  on('italic', editor.isActive('italic'));
  on('underline', editor.isActive('underline'));
  on('strike', editor.isActive('strike'));
  on('quote', editor.isActive('blockquote'));
  on('bullet', editor.isActive('bulletList'));
  on('ordered', editor.isActive('orderedList'));
  on('link', editor.isActive('link'));
  for (const a of ['left', 'center', 'right', 'justify']) on(`align-${a}`, editor.isActive({ textAlign: a }));
  $<HTMLSelectElement>('#tb-block').value = editor.isActive('heading', { level: 2 }) ? 'h2' : editor.isActive('heading', { level: 3 }) ? 'h3' : 'p';
  const size = String(editor.getAttributes('textStyle').fontSize ?? '').replace('px', '');
  $<HTMLSelectElement>('#tb-size').value = [...$<HTMLSelectElement>('#tb-size').options].some((o) => o.value === size) ? size : '';
  $('#color-mark').style.setProperty('--sw', editor.getAttributes('textStyle').color || '#e03131');
  $('#bg-mark').style.setProperty('--sw', editor.getAttributes('textStyle').backgroundColor || '#fff3bf');
  $('#tb-table').hidden = !editor.isActive('table');
  const isImg = editor.isActive('image');
  $('#tb-image').hidden = !isImg;
  const sel = editor.state.selection;
  const inRow = isImg && editor.state.doc.resolve(sel.from).parent.type.name === 'imageRow';
  $('#img-sizing').hidden = inRow;
  $('#img-row-tools').hidden = !inRow;
  if (isImg) {
    const { width, align } = editor.getAttributes('image');
    const w = width ? parseInt(width, 10) : 100;
    $<HTMLInputElement>('#img-range').value = String(w);
    $('#img-size').textContent = `${w}%`;
    for (const n of [25, 50, 75, 100]) on(`img-w${n}`, w === n);
    on('img-left', !align);
    on('img-center', align === 'center');
    on('img-right', align === 'right');
  }
  const block = editor.isActive('heading') ? editor.getAttributes('heading') : editor.getAttributes('paragraph');
  const pick = (id: string, v: unknown) => {
    const sel = $<HTMLSelectElement>(id);
    sel.value = [...sel.options].some((o) => o.value === v) ? String(v) : '';
  };
  pick('#sp-line', block.lineHeight ?? '');
  pick('#sp-para', block.spaceAfter ?? '');
  pick('#sp-letter', editor.getAttributes('textStyle').letterSpacing ?? '');
}

// 사진: 가로 1600px 이하 WebP로 줄여서 넣습니다. 저장할 때 서버로 올립니다.
function shrink(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      const scale = Math.min(1, 1600 / img.naturalWidth);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      const webp = canvas.toDataURL('image/webp', 0.85);
      resolve(webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => reject(new Error('사진을 열 수 없어요.'));
    img.src = url;
  });
}

async function insertImages(files: File[]) {
  for (const f of files) {
    try {
      const src = await shrink(f);
      // 사진 다음에 빈 줄을 두어 이어서 글을 쓰거나 다른 것을 넣어도 사진이 지워지지 않게 합니다.
      editor!.chain().focus().insertContent([
        { type: 'image', attrs: { src, alt: f.name.replace(/\.[^.]+$/, '') } },
        { type: 'paragraph' },
      ]).run();
    } catch (err) {
      toast((err as Error).message, true);
    }
  }
}
$<HTMLInputElement>('#image-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  insertImages([...(input.files ?? [])]);
  input.value = '';
});

function fillCategorySelect(selected?: string) {
  $('#m-category').innerHTML = categories.map((c) => `<option value="${esc(c.slug)}">${esc(c.name)}</option>`).join('');
  if (selected) $<HTMLSelectElement>('#m-category').value = selected;
}

// ---------- 쓰던 글 자동 보관 ----------
let loadedUpdated = '';
const META_FIELDS = ['#m-slug', '#m-category', '#m-summary', '#m-patch', '#m-updated', '#m-order'];
const backupKey = () => (current.about ? 'about' : current.file ?? 'new');
let lastBackup = '';
async function backupNow() {
  if (!editor || $('#view-editor').hidden || !dirty) return;
  const meta: Record<string, string> = {};
  for (const id of META_FIELDS) meta[id] = $<HTMLInputElement>(id).value;
  const b = { key: backupKey(), title: $<HTMLInputElement>('#ed-title').value, body: editor.getHTML(), meta, keywords: [...keywords], savedAt: Date.now() };
  const sig = JSON.stringify([b.key, b.title, b.body, b.meta, b.keywords]);
  if (sig === lastBackup) return;
  lastBackup = sig;
  await saveBackup(b);
}
setInterval(() => void backupNow(), 3000);
window.addEventListener('pagehide', () => void backupNow());

function applyBackup(b: Awaited<ReturnType<typeof loadBackup>>) {
  if (!b || !editor) return;
  $<HTMLInputElement>('#ed-title').value = b.title;
  if (!current.about) {
    for (const [id, v] of Object.entries(b.meta)) if ($(id)) $<HTMLInputElement>(id).value = v;
    setKeywords(b.keywords ?? []);
  }
  editor.commands.setContent(b.body);
  dirty = true;
  lastBackup = '';
  updateToc();
}

// 편집기를 열 때 보관해 둔 글이 있으면 되살릴지 물어봅니다. (로그인하고 돌아온 경우는 바로 되살림)
async function offerBackup() {
  const box = $('#ed-restore');
  box.hidden = true;
  const key = backupKey();
  const b = await loadBackup(key);
  if (!b || backupKey() !== key || $('#view-editor').hidden) return;
  let resume = false;
  try {
    resume = localStorage.getItem(RESUME) !== null;
    localStorage.removeItem(RESUME);
  } catch {
    /* 무시 */
  }
  if (resume) {
    applyBackup(b);
    toast('로그인 전에 쓰던 글을 되살렸어요. 발행(저장)을 다시 눌러 주세요.');
    return;
  }
  const when = new Date(b.savedAt).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  $('#ed-restore-msg').textContent = `저장하지 않은 채 남은 글이 있어요 (${when}${b.title ? ` · ${b.title}` : ''}).`;
  box.hidden = false;
  $('#ed-restore-yes').onclick = () => {
    box.hidden = true;
    applyBackup(b);
    toast('쓰던 글을 되살렸어요.');
  };
  $('#ed-restore-no').onclick = () => {
    box.hidden = true;
    clearBackup(key);
  };
}

async function openEditor(file: string | null) {
  if (!editor) makeEditor();
  show('editor');
  current = { file };
  fillCategorySelect();
  const set = (id: string, v: unknown) => ($<HTMLInputElement>(id).value = v == null ? '' : String(v));
  $('#ed-delete').hidden = !file;
  $('#ed-meta').hidden = false;
  $('#kw').hidden = false;
  $('#editor').classList.add('numbered');
  if (!file) {
    const stamp = today().replace(/-/g, '');
    set('#ed-title', '');
    set('#m-slug', `post-${stamp}-${Math.random().toString(36).slice(2, 5)}`);
    set('#m-summary', '');
    set('#m-patch', '');
    set('#m-updated', today());
    loadedUpdated = '';
    setKeywords(kwDefaults);
    set('#m-order', 100);
    current.draft = true;
    ($('#ed-meta') as HTMLDetailsElement).open = true;
    editor!.commands.setContent('');
    $('#ed-state').textContent = '새 글';
  } else {
    $('#ed-state').textContent = '불러오는 중…';
    editor!.commands.setContent('');
    try {
      const { data, body } = await api(`/api/posts?file=${encodeURIComponent(file)}`);
      set('#ed-title', data.title);
      set('#m-slug', data.slug);
      fillCategorySelect(data.category);
      set('#m-summary', data.summary);
      set('#m-patch', data.patch);
      set('#m-updated', data.updated);
      // 불러온 날짜를 기억해 두고, 저장할 때 그대로면 오늘 날짜로 바꿔요 (직접 바꾼 날짜는 그대로 둠)
      loadedUpdated = String(data.updated ?? '');
      setKeywords(data.tags ?? []);
      set('#m-order', data.order ?? 100);
      current.draft = Boolean(data.draft);
      ($('#ed-meta') as HTMLDetailsElement).open = false;
      editor!.commands.setContent(toHtml(body));
      $('#ed-state').textContent = '';
    } catch (err) {
      toast((err as Error).message, true);
    }
  }
  dirty = false;
  lastBackup = '';
  updateToc();
  editorButtons();
  $<HTMLInputElement>('#ed-title').focus();
  await offerBackup();
}

// 사이트 소개: 글과 같은 편집기를 쓰고, 글 정보와 삭제 버튼만 숨깁니다.
async function openAbout() {
  if (!editor) makeEditor();
  show('editor');
  current = { file: null, about: true };
  $('#ed-delete').hidden = true;
  $('#kw').hidden = true;
  $('#editor').classList.remove('numbered');
  editorButtons();
  $('#ed-meta').hidden = true;
  $('#ed-state').textContent = '불러오는 중…';
  editor!.commands.setContent('');
  try {
    const { data, body } = await api('/api/about');
    $<HTMLInputElement>('#ed-title').value = data.title ?? '사이트 소개';
    editor!.commands.setContent(toHtml(body));
    $('#ed-state').textContent = '사이트 소개';
  } catch (err) {
    $('#ed-state').textContent = '';
    toast((err as Error).message, true);
  }
  dirty = false;
  lastBackup = '';
  updateToc();
  await offerBackup();
}

$('#ed-title').addEventListener('input', () => (dirty = true));
$('#ed-meta').addEventListener('input', () => (dirty = true));

// 임시 저장: 사이트에 안 보이게 저장하고 편집기에 그대로 남습니다.
// 발행(저장): 사이트에 올리고 이전 화면으로 돌아갑니다.
function editorButtons() {
  const about = Boolean(current.about);
  // 이미 발행한 글은 임시 저장으로 내리지 않게 버튼을 숨깁니다.
  $('#ed-draft').hidden = about || !current.draft;
  $('#ed-save').textContent = about || !current.draft ? '저장' : '발행';
}

async function doSave(asDraft: boolean) {
  if (!editor) return;
  const btns = [$<HTMLButtonElement>('#ed-save'), $<HTMLButtonElement>('#ed-draft')];
  const val = (id: string) => $<HTMLInputElement>(id).value.trim();
  const about = Boolean(current.about);
  const slug = about ? 'about' : val('#m-slug');
  if (!val('#ed-title') && !asDraft) return toast('제목을 적어 주세요.', true);
  if (!about && !/^[a-z0-9-]+$/.test(slug)) {
    ($('#ed-meta') as HTMLDetailsElement).open = true;
    $<HTMLInputElement>('#m-slug').focus();
    return toast('주소는 영문 소문자, 숫자, 하이픈(-)만 쓸 수 있어요.', true);
  }
  btns.forEach((b) => (b.disabled = true));
  try {
    // 본문 속 새 사진을 먼저 올리고, 주소를 /media/... 로 바꿉니다.
    const doc = new DOMParser().parseFromString(`<body>${editor.getHTML()}</body>`, 'text/html');
    const images: { name: string; sha: string }[] = [];
    const pending = [...doc.querySelectorAll('img')].filter((i) => i.src.startsWith('data:'));
    let n = 0;
    for (const img of pending) {
      $('#ed-state').textContent = `사진 올리는 중 ${++n}/${pending.length}`;
      const { sha, ext } = await api('/api/upload', { method: 'POST', body: JSON.stringify({ data: img.getAttribute('src') }) });
      const name = `${slug}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      images.push({ name, sha });
      img.setAttribute('src', `/media/${name}`);
    }
    $('#ed-state').textContent = '저장하는 중…';
    const body = doc.body.innerHTML;
    if (about) {
      await api('/api/about', { method: 'POST', body: JSON.stringify({ title: val('#ed-title'), body, images }) });
      dirty = false;
      await clearBackup('about');
      $('#ed-state').textContent = '';
      toast('사이트 소개를 저장했어요. 1~2분 뒤 사이트에 반영돼요.');
      location.hash = returnTo;
      return;
    }
    const res = await api('/api/posts', {
      method: 'POST',
      body: JSON.stringify({
        originalFile: current.file,
        images,
        body,
        data: {
          title: val('#ed-title') || '(제목 없음)',
          slug,
          category: $<HTMLSelectElement>('#m-category').value,
          summary: val('#m-summary'),
          patch: val('#m-patch'),
          updated: !val('#m-updated') || val('#m-updated') === loadedUpdated ? today() : val('#m-updated'),
          tags: keywords,
          order: Number(val('#m-order') || 100),
          draft: asDraft,
        },
      }),
    });
    await clearBackup(backupKey());
    if (res.file !== current.file) await clearBackup(res.file);
    current.file = res.file;
    dirty = false;
    lastBackup = '';
    if (asDraft) {
      editor.commands.setContent(body);
      if (!val('#ed-title')) $<HTMLInputElement>('#ed-title').value = '(제목 없음)';
      history.replaceState(null, '', `#edit/${encodeURIComponent(res.file)}`);
      $('#ed-delete').hidden = false;
      $('#ed-state').textContent = `임시 저장됨 ${new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`;
      toast(`임시 저장했어요. 사이트에는 안 보여요. (임시 저장 글 ${res.drafts}/${res.maxDrafts})`);
      loadAll().catch(() => {});
      return;
    }
    $('#ed-state').textContent = '목록 새로 고치는 중…';
    await loadAll().catch(() => {});
    $('#ed-state').textContent = '';
    toast('저장했어요. 1~2분 뒤 사이트에 반영돼요.');
    // 저장하면 편집기에 들어오기 전 화면으로 돌아갑니다.
    location.hash = returnTo;
  } catch (err) {
    $('#ed-state').textContent = '';
    toast((err as Error).message, true);
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}
$('#ed-save').addEventListener('click', () => doSave(false));
$('#ed-draft').addEventListener('click', () => doSave(true));

// ---------- 키워드 해시태그 ----------
const KW_MAX = 10;
let keywords: string[] = [];
let kwDefaults: string[] = [];
const normKw = (t: string) => t.replace(/^#+/, '').replace(/[,#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 20);
function setKeywords(list: string[]) {
  keywords = [];
  for (const t of list) addKeyword(t, true);
  renderKeywords();
}
function addKeyword(raw: string, quiet = false) {
  const t = normKw(raw);
  if (!t || keywords.some((k) => k.toLowerCase() === t.toLowerCase())) return;
  if (keywords.length >= KW_MAX) return void (quiet || toast(`키워드는 ${KW_MAX}개까지 넣을 수 있어요.`, true));
  keywords.push(t);
  if (!quiet) (dirty = true), renderKeywords();
}
function renderKeywords() {
  $('#kw-chips').replaceChildren(
    ...keywords.map((k, i) => {
      const chip = document.createElement('span');
      chip.className = 'kw-chip';
      chip.textContent = `#${k}`;
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.title = '빼기';
      x.addEventListener('click', () => {
        keywords.splice(i, 1);
        dirty = true;
        renderKeywords();
      });
      chip.append(x);
      return chip;
    }),
  );
  $('#kw-count').textContent = `${keywords.length}/${KW_MAX}`;
  $<HTMLInputElement>('#kw-input').disabled = keywords.length >= KW_MAX;
  $('#kw-defaults').textContent = kwDefaults.length ? `기본값: ${kwDefaults.map((k) => '#' + k).join(' ')}` : '기본값 없음';
}
const kwInput = $<HTMLInputElement>('#kw-input');
// 한글 입력 중에 Enter를 누르면 글자가 확정된 뒤에 키워드로 넣습니다.
let kwEnterWhileComposing = false;
kwInput.addEventListener('compositionend', () => {
  if (!kwEnterWhileComposing) return;
  kwEnterWhileComposing = false;
  setTimeout(() => {
    addKeyword(kwInput.value);
    kwInput.value = '';
  });
});
kwInput.addEventListener('keydown', (e) => {
  if (e.isComposing) {
    if (e.key === 'Enter') kwEnterWhileComposing = true;
    return;
  }
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    addKeyword(kwInput.value);
    kwInput.value = '';
  } else if (e.key === 'Backspace' && !kwInput.value && keywords.length) {
    keywords.pop();
    dirty = true;
    renderKeywords();
  }
});
kwInput.addEventListener('blur', () => {
  if (kwInput.value.trim()) addKeyword(kwInput.value);
  kwInput.value = '';
});
$('#kw-box').addEventListener('click', () => kwInput.focus());
$('#kw-load').addEventListener('click', () => {
  if (!kwDefaults.length) return toast('저장된 기본 키워드가 없어요. 키워드를 넣고 "기본값으로 저장"을 눌러 주세요.', true);
  const before = keywords.length;
  for (const k of kwDefaults) addKeyword(k, true);
  if (keywords.length !== before) dirty = true;
  renderKeywords();
});
$('#kw-set').addEventListener('click', async () => {
  try {
    const r = await api('/api/keywords', { method: 'POST', body: JSON.stringify({ defaults: keywords }) });
    kwDefaults = r.defaults;
    renderKeywords();
    toast(keywords.length ? '기본 키워드를 저장했어요. 새 글에 자동으로 들어가요.' : '기본 키워드를 비웠어요.');
  } catch (err) {
    toast((err as Error).message, true);
  }
});
async function loadKeywordDefaults() {
  try {
    kwDefaults = (await api('/api/keywords')).defaults ?? [];
  } catch {
    kwDefaults = [];
  }
}

$('#ed-delete').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('#ed-delete');
  if (!current.file) return;
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = '정말 삭제할까요? 한 번 더 누르세요';
    setTimeout(() => {
      btn.dataset.confirm = '';
      btn.textContent = '삭제';
    }, 4000);
    return;
  }
  btn.disabled = true;
  try {
    await api(`/api/posts?file=${encodeURIComponent(current.file)}`, { method: 'DELETE' });
    toast('글을 삭제했어요.');
    dirty = false;
    await loadAll();
    location.hash = '#list';
  } catch (err) {
    toast((err as Error).message, true);
  } finally {
    btn.disabled = false;
    btn.dataset.confirm = '';
    btn.textContent = '삭제';
  }
});

window.addEventListener('beforeunload', (e) => {
  if (dirty && !leaving) e.preventDefault();
});

// 링크 주소 정리: 이메일은 mailto:, 전화번호는 tel:, 도메인만 적으면 https:// 를 붙입니다.
function linkHref(raw: string) {
  const v = raw.trim();
  if (/^(https?:|mailto:|tel:|sms:|\/|#)/i.test(v)) return v;
  if (/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(v)) return `mailto:${v}`;
  if (/^\+?[\d\s-]{7,}$/.test(v)) return `tel:${v.replace(/[\s-]/g, '')}`;
  return `https://${v}`;
}

// ---------- 화면 이동 ----------
// 편집기에 들어오기 전 화면 (저장 후 돌아갈 곳)
let returnTo = '#list';
function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h !== 'new' && h !== 'about' && !h.startsWith('edit/')) returnTo = `#${h || 'list'}`;
  if (h === 'new') return openEditor(null);
  if (h.startsWith('edit/')) return openEditor(h.slice(5));
  if (h === 'about') return openAbout();
  if (h === 'board') {
    show('board');
    return loadBoard(api);
  }
  if (h === 'stats') {
    show('stats');
    return loadStats(api);
  }
  if (h === 'categories') {
    catDraft = categories.map((c) => ({ ...c }));
    renderCats();
    return show('categories');
  }
  renderList();
  show('list');
  loadViews();
}
window.addEventListener('hashchange', () => {
  if (dirty && !$('#view-editor').hidden && !location.hash.startsWith('#edit/') && location.hash !== '#about') {
    // 저장하지 않은 글이 있으면 알려 줍니다 (내용은 그대로 남아 있음)
    toast('저장하지 않은 내용이 있어요. 글쓰기 화면으로 돌아가 저장해 주세요.', true);
  }
  route();
});

setupNotice(api, toast);

(window as any).__adminReady = true;
(async function boot() {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    const s = await (await fetch('/api/login', { signal: ctl.signal, cache: 'no-store' })).json();
    clearTimeout(timer);
    const g = new URLSearchParams(location.search).get('g');
    if (g) {
      history.replaceState(null, '', location.pathname + location.hash);
      const msg: Record<string, string> = {
        denied: '허용한 Google 계정이 아니에요. 관리자 계정으로 다시 로그인해 주세요.',
        expired: '로그인 시간이 지났어요. 비밀번호부터 다시 입력해 주세요.',
        cancel: 'Google 로그인을 취소했어요.',
        fail: 'Google 로그인에 실패했어요. 잠시 뒤 다시 해 주세요.',
        badid: 'Vercel의 GOOGLE_CLIENT_ID 값이 클라이언트 ID 모양(….apps.googleusercontent.com)이 아니에요. 값을 다시 확인해 주세요.',
      };
      toast(msg[g] ?? msg.fail, true);
    }
    $('#twostep-off').hidden = s.twoStep !== false;
    if (!s.configured) return show('setup');
    if (!s.loggedIn) return show('login');
    await loadAll();
    booted = true;
    // Google 로그인을 하고 돌아왔으면 쓰던 화면으로
    try {
      const back = localStorage.getItem(RESUME);
      if (back && back !== location.hash) history.replaceState(null, '', location.pathname + back);
    } catch {
      /* 무시 */
    }
    route();
  } catch {
    show('login');
    toast('서버 연결이 느려요. 잠시 뒤 새로고침해 주세요.', true);
  }
})();
