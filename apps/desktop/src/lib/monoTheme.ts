import type { ThemeRegistration } from 'shiki';

/**
 * 单色语法高亮主题。
 *
 * 原来的 github-dark / github-light 自带蓝绿紫，和「纯黑白主题」冲突。
 * 这里自定义两套主题：只使用灰度（R=G=B），靠**明度差 + 粗细/斜体**区分 token 类型，
 * 不引入任何色相。前景色刻意略低于正文 ink，避免代码块比正文更抢眼。
 */

const DARK = {
  fg: '#e8e8e8',
  comment: '#7c7c7c',
  keyword: '#ffffff',
  string: '#b4b4b4',
  number: '#dcdcdc',
  func: '#fbfbfb',
  variable: '#c9c9c9',
  type: '#dedede',
  punctuation: '#969696',
  tag: '#d2d2d2',
};

const LIGHT = {
  fg: '#1a1a1a',
  comment: '#8a8a8a',
  keyword: '#000000',
  string: '#4a4a4a',
  number: '#2b2b2b',
  func: '#000000',
  variable: '#3a3a3a',
  type: '#1f1f1f',
  punctuation: '#6a6a6a',
  tag: '#2e2e2e',
};

const build = (
  name: string,
  type: 'dark' | 'light',
  c: typeof DARK,
  background: string,
): ThemeRegistration => ({
  name,
  type,
  colors: {
    'editor.background': background,
    'editor.foreground': c.fg,
  },
  settings: [
    { settings: { foreground: c.fg } },
    { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: c.comment, fontStyle: 'italic' } },
    {
      scope: ['keyword', 'keyword.control', 'storage', 'storage.type', 'storage.modifier'],
      settings: { foreground: c.keyword, fontStyle: 'bold' },
    },
    { scope: ['string', 'string.quoted', 'string.template'], settings: { foreground: c.string } },
    { scope: ['constant.numeric', 'constant.language', 'constant.character'], settings: { foreground: c.number } },
    {
      scope: ['entity.name.function', 'support.function', 'meta.function-call'],
      settings: { foreground: c.func },
    },
    { scope: ['variable', 'variable.other', 'variable.parameter', 'meta.object-literal.key'], settings: { foreground: c.variable } },
    {
      scope: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class'],
      settings: { foreground: c.type },
    },
    { scope: ['punctuation', 'meta.brace', 'keyword.operator'], settings: { foreground: c.punctuation } },
    { scope: ['entity.name.tag', 'entity.other.attribute-name'], settings: { foreground: c.tag } },
    { scope: ['invalid', 'invalid.illegal'], settings: { foreground: c.keyword, fontStyle: 'underline' } },
  ],
});

export const monoDark = build('mono-dark', 'dark', DARK, '#00000000');
export const monoLight = build('mono-light', 'light', LIGHT, '#00000000');
