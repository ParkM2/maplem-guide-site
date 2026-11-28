import { getCollection } from 'astro:content';

export const SITE_NAME = '메이플스토리M 공략노트';
// 질문/의견 게시판 공개 스위치.
// false: 메뉴에서 숨기고, 방문자가 /board/ 주소로 들어와도 "없는 페이지"로 보여요(관리자 로그인 상태면 볼 수 있음).
// true 로 바꾸면 다시 열려요. 글·댓글·사진은 지워지지 않고 그대로 남아 있어요.
export const BOARD_OPEN = false;

export const SITE_DESC = '메이플스토리M 내실, 장비, 보스, 메소, 직업 공략을 간단하게 정리한 비공식 팬 사이트';

const base = import.meta.env.BASE_URL.replace(/\/$/, '');
export const url = (path = '/') => base + (path.startsWith('/') ? path : '/' + path);

export async function getCategories() {
  const list = await getCollection('categories');
  return list.map((c) => c.data).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ko'));
}

export async function getPosts() {
  const list = await getCollection('posts', (p) => !p.data.draft);
  return list.sort((a, b) => a.data.order - b.data.order || b.data.updated.valueOf() - a.data.updated.valueOf());
}

export const postUrl = (p: { data: { category: string; slug: string } }) => url(`/${p.data.category}/${p.data.slug}/`);

export const fmtDate = (d: Date) =>
  `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
