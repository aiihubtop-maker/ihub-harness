import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import type { LanguageRegistration } from 'shiki';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

/**
 * 单个语言的动态加载器。
 *
 * 每个 `import()` 都是字面量，Vite 会把对应语法包拆成独立 chunk，
 * 只有真正渲染该语言代码块时才会下载，避免把全部语言打进首屏包。
 *
 * 注意：必须直接引用 `@shikijs/langs/<lang>`。
 * 若走 `shiki/langs/<lang>.mjs` 转发，会连带把聚合了全部语言的
 * `shiki/dist/langs.mjs` 拉进构建，产物膨胀到 2MB+。
 */
type LanguageLoader = () => Promise<LanguageRegistration[]>;

const LANGUAGE_LOADERS: Record<string, LanguageLoader> = {
  bash: () => import('@shikijs/langs/bash').then((m) => m.default),
  c: () => import('@shikijs/langs/c').then((m) => m.default),
  cpp: () => import('@shikijs/langs/cpp').then((m) => m.default),
  csharp: () => import('@shikijs/langs/csharp').then((m) => m.default),
  css: () => import('@shikijs/langs/css').then((m) => m.default),
  diff: () => import('@shikijs/langs/diff').then((m) => m.default),
  dockerfile: () => import('@shikijs/langs/dockerfile').then((m) => m.default),
  go: () => import('@shikijs/langs/go').then((m) => m.default),
  graphql: () => import('@shikijs/langs/graphql').then((m) => m.default),
  html: () => import('@shikijs/langs/html').then((m) => m.default),
  ini: () => import('@shikijs/langs/ini').then((m) => m.default),
  java: () => import('@shikijs/langs/java').then((m) => m.default),
  javascript: () => import('@shikijs/langs/javascript').then((m) => m.default),
  json: () => import('@shikijs/langs/json').then((m) => m.default),
  jsonc: () => import('@shikijs/langs/jsonc').then((m) => m.default),
  jsx: () => import('@shikijs/langs/jsx').then((m) => m.default),
  kotlin: () => import('@shikijs/langs/kotlin').then((m) => m.default),
  lua: () => import('@shikijs/langs/lua').then((m) => m.default),
  markdown: () => import('@shikijs/langs/markdown').then((m) => m.default),
  nginx: () => import('@shikijs/langs/nginx').then((m) => m.default),
  php: () => import('@shikijs/langs/php').then((m) => m.default),
  powershell: () => import('@shikijs/langs/powershell').then((m) => m.default),
  python: () => import('@shikijs/langs/python').then((m) => m.default),
  ruby: () => import('@shikijs/langs/ruby').then((m) => m.default),
  rust: () => import('@shikijs/langs/rust').then((m) => m.default),
  scala: () => import('@shikijs/langs/scala').then((m) => m.default),
  sql: () => import('@shikijs/langs/sql').then((m) => m.default),
  swift: () => import('@shikijs/langs/swift').then((m) => m.default),
  toml: () => import('@shikijs/langs/toml').then((m) => m.default),
  tsx: () => import('@shikijs/langs/tsx').then((m) => m.default),
  typescript: () => import('@shikijs/langs/typescript').then((m) => m.default),
  vue: () => import('@shikijs/langs/vue').then((m) => m.default),
  xml: () => import('@shikijs/langs/xml').then((m) => m.default),
  yaml: () => import('@shikijs/langs/yaml').then((m) => m.default),
};

/** 常见别名 → shiki 语言 id。 */
const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  py: 'python',
  python3: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  yml: 'yaml',
  golang: 'go',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  htm: 'html',
  md: 'markdown',
  text: 'txt',
  plaintext: 'txt',
  plain: 'txt',
};

/** 归一语言名；未识别的语言原样返回，由渲染层回退到纯文本。 */
function normalizeLanguage(language?: string): string {
  const key = language?.trim().toLowerCase();
  if (!key) return 'txt';
  return LANGUAGE_ALIASES[key] ?? key;
}

/** 高亮器单例：整个页面共用一个实例，避免每段代码都重新创建。 */
let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguages = new Set<string>();
/** 同一语言并发加载时的在途 promise，避免重复 loadLanguage。 */
const languagePromises = new Map<string, Promise<void>>();

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      // 直接引用 @shikijs/themes/<name>，避免拉进聚合全部主题的转发文件
      const [light, dark] = await Promise.all([
        import('@shikijs/themes/github-light'),
        import('@shikijs/themes/github-dark'),
      ]);
      return createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [],
        // JS 正则引擎无需 wasm，体积远小于 oniguruma
        engine: createJavaScriptRegexEngine(),
      });
    })().catch((error: unknown) => {
      // 失败后允许下次重试
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

/** 高亮结果缓存：流式追加时同一段代码不必重复高亮。 */
const HTML_CACHE_LIMIT = 64;
const htmlCache = new Map<string, string>();

function cacheKey(language: string, code: string): string {
  return `${language}\u0000${code}`;
}

function readCache(key: string): string | null {
  return htmlCache.get(key) ?? null;
}

function writeCache(key: string, html: string): void {
  if (htmlCache.size >= HTML_CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value;
    if (oldest !== undefined) htmlCache.delete(oldest);
  }
  htmlCache.set(key, html);
}

/**
 * 生成高亮 HTML。
 *
 * - 双主题输出：shiki 写出 `--shiki-light` / `--shiki-dark` 变量，
 *   明暗切换由 CSS 变量决定，无需监听主题变化重新渲染。
 * - 语言未收录或高亮失败时返回 null，由调用方回退到纯文本。
 */
async function highlightCode(language: string, code: string): Promise<string | null> {
  const loader = LANGUAGE_LOADERS[language];
  if (!loader) return null;

  const key = cacheKey(language, code);
  const cached = readCache(key);
  if (cached !== null) return cached;

  const highlighter = await getHighlighter();
  if (!loadedLanguages.has(language)) {
    let pending = languagePromises.get(language);
    if (!pending) {
      pending = (async () => {
        const registrations = await loader();
        await highlighter.loadLanguage(registrations);
        loadedLanguages.add(language);
      })().finally(() => {
        languagePromises.delete(language);
      });
      languagePromises.set(language, pending);
    }
    await pending;
  }

  const html = highlighter.codeToHtml(code, {
    lang: language,
    themes: { light: 'github-light', dark: 'github-dark' },
    defaultColor: false,
  });
  writeCache(key, html);
  return html;
}

export interface CodeBlockProps {
  /** 原始代码文本。 */
  code: string;
  /** 语言名，支持常见别名；未收录时按纯文本渲染。 */
  language?: string;
}

export function CodeBlock({ code, language }: CodeBlockProps) {
  const normalized = normalizeLanguage(language);
  // markdown 代码块普遍带一个结尾换行，去掉以免多渲染一个空行
  const source = useMemo(() => (code.endsWith('\n') ? code.slice(0, -1) : code), [code]);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    const cached = readCache(cacheKey(normalized, source));
    if (cached !== null) {
      setHtml(cached);
      return () => {
        cancelled = true;
      };
    }
    // 高亮未完成时先渲染纯文本占位
    setHtml(null);
    highlightCode(normalized, source)
      .then((result) => {
        if (!cancelled) setHtml(result);
      })
      .catch(() => {
        if (!cancelled) setHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [normalized, source]);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(source);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }, [source]);

  const label = LANGUAGE_LOADERS[normalized] ? normalized : (language?.trim() || 'text');

  return (
    <div
      data-code-block=""
      className={cn(
        'group relative my-3 overflow-hidden rounded-lg border border-border bg-card',
        // shiki 双主题变量：默认取亮色，dark 变体取暗色
        '[&_pre]:m-0 [&_pre]:bg-transparent [&_pre]:font-mono [&_pre]:text-sm [&_pre]:leading-6 [&_pre]:whitespace-pre',
        '[&_pre]:text-[var(--shiki-light)] [&_span]:text-[var(--shiki-light)]',
        'dark:[&_pre]:text-[var(--shiki-dark)] dark:[&_span]:text-[var(--shiki-dark)]',
      )}
    >
      <div className="flex items-center justify-between border-b border-border bg-muted/60 px-3 py-1.5">
        <span className="font-mono text-xs text-muted-foreground">{label}</span>
        <Tip label={copied ? '已复制' : '复制代码'}>
          <button
            type="button"
            onClick={handleCopy}
            aria-label={copied ? '已复制' : '复制代码'}
            className="inline-flex items-center justify-center rounded-sm p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </Tip>
      </div>

      {html !== null ? (
        <div className="ihub-scroll-thin overflow-x-auto p-3" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="ihub-scroll-thin overflow-x-auto p-3 text-sm font-mono leading-6 whitespace-pre">
          <code className="font-mono">{source}</code>
        </pre>
      )}
    </div>
  );
}

export default CodeBlock;
