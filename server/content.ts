import { ServiceError } from './errors';
import { resolveModel } from './config';
import type { ArticleInput, Section } from '../shared/types';

export function youtubeUrl(input: string): string {
  let url: URL;
  try { url = new URL(input); }
  catch { throw new ServiceError('请输入有效的 YouTube 视频链接。', 400); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new ServiceError('请输入有效的 YouTube 视频链接。', 400);
  }

  let id: string | null = null;
  if (url.hostname === 'youtu.be') {
    id = /^\/([\w-]{11})\/?$/.exec(url.pathname)?.[1] ?? null;
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    id = url.pathname === '/watch'
      ? url.searchParams.get('v')
      : /^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1] ?? null;
  }
  if (!id || !/^[\w-]{11}$/.test(id)) {
    throw new ServiceError('请提供包含有效视频 ID 的 YouTube 链接。', 400);
  }
  return `https://www.youtube.com/watch?v=${id}`;
}

export function parseArticleInput(value: unknown, configuredModel?: string): ArticleInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceError('请求参数格式错误。', 400);
  const input = value as Record<string, unknown>;
  const source = input.source ?? 'youtube';
  if (source !== 'youtube' && source !== 'sample') throw new ServiceError('字幕来源无效。', 400);
  if (input.requirements !== undefined && (typeof input.requirements !== 'string' || input.requirements.length > 4000)) {
    throw new ServiceError('生成要求最多 4000 字符。', 400);
  }
  if (input.model !== undefined && typeof input.model !== 'string') throw new ServiceError('请选择列表中的模型。', 400);
  return {
    source,
    url: source === 'youtube' ? youtubeUrl(typeof input.url === 'string' ? input.url : '') : '',
    requirements: typeof input.requirements === 'string' ? input.requirements.trim() : '',
    model: resolveModel(input.model as string | undefined, configuredModel),
  };
}

export function articleTitle(markdown: string): string {
  return /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*\r?$/m.exec(markdown)?.[1]?.trim() ?? '';
}

export function parseArticle(markdown: string): { title: string; intro: string; sections: Section[] } {
  const sections: Section[] = [];
  const intro: string[] = [];
  let title = '';
  let fence = '';
  for (const line of markdown.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const inFence = Boolean(fence);
    if (marker && !fence) fence = marker;
    else if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = '';
    const heading = !inFence && !marker && /^(#{1,2})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*\r?$/.exec(line);
    if (heading && heading[1] === '#') {
      if (title || sections.length) throw new ServiceError('文章标题结构无效，请重新生成。', 502);
      title = heading[2].trim();
    }
    if (heading && heading[1] === '##') {
      sections.push({ id: `section-${sections.length + 1}`, title: heading[2].trim(), markdown: '' });
    } else if (sections.length) sections[sections.length - 1].markdown += `${line}\n`;
    else intro.push(line);
  }
  if (!title || !sections.length || sections.some(section => !section.title || !section.markdown.trim())) {
    throw new ServiceError('模型未返回有效的分章文章，请重新生成。', 502);
  }
  return { title, intro: intro.join('\n').trim(), sections: sections.map(section => ({ ...section, markdown: section.markdown.trim() })) };
}
