import { defineMiddleware } from 'astro:middleware';
import type { APIContext } from 'astro';
import { BOARD_OPEN, url } from './lib/site';
import { isLoggedIn, json } from './lib/server/auth';

// 질문/의견 게시판을 숨겼을 때(src/lib/site.ts 의 BOARD_OPEN = false)
// 방문자에게는 게시판 페이지와 게시판 API를 "없는 페이지"로 보여 줍니다.
// 관리자로 로그인한 사람은 그대로 볼 수 있어요(관리 화면의 게시판 탭 포함).
const boardPage = url('/board');
const boardApi = url('/api/board');

export const onRequest = defineMiddleware(async (ctx, next) => {
  if (BOARD_OPEN || ctx.isPrerendered) return next();
  const p = ctx.url.pathname;
  const isPage = p === boardPage || p.startsWith(boardPage + '/');
  const isApi = p === boardApi || p.startsWith(boardApi + '/');
  if (!isPage && !isApi) return next();
  if (isLoggedIn(ctx as unknown as APIContext)) return next();
  if (isApi) return json({ error: '지금은 게시판을 쉬고 있어요.' }, 404);
  // 빈 404 응답을 주면 사이트의 "페이지를 찾을 수 없어요" 화면이 대신 보여요.
  return new Response(null, { status: 404 });
});
