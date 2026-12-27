import { isValidElement, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { CodeBlock } from './CodeBlock';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';

/** 把 React 节点递归还原成纯文本（用于抽取代码块内容）。 */
function toText(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(toText).join('');
  return '';
}

/**
 * 从 `<pre>` 的子节点里抽出代码文本与语言名。
 *
 * react-markdown 会先渲染 `code` 组件再交给 `pre`，
 * 因此这里读到的 className 里仍带有原始的 `language-xxx`。
 */
function extractCodeBlock(children: ReactNode): { code: string; language?: string } | null {
  if (!isValidElement(children)) return null;
  const props = children.props as { className?: string; children?: ReactNode };
  const className = typeof props.className === 'string' ? props.className : '';
  const match = /language-([\w+#.-]+)/.exec(className);
  const code = toText(props.children);
  if (!code) return null;
  return { code, language: match?.[1] };
}

const components: Components = {
  pre({ node: _node, children }) {
    const block = extractCodeBlock(children);
    if (!block) {
      return (
        <pre className="ihub-scroll-thin my-3 overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 text-sm leading-6">
          {children}
        </pre>
      );
    }
    return <CodeBlock code={block.code} language={block.language} />;
  },

  code({ node: _node, className, children, ...props }) {
    return (
      <code
        className={cn('rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground', className)}
        {...props}
      >
        {children}
      </code>
    );
  },

  a({ node: _node, className, children, ...props }) {
    return (
      <a
        {...props}
        target="_blank"
        rel="noopener noreferrer"
        className={cn('text-primary underline underline-offset-4 hover:opacity-80', className)}
      >
        {children}
      </a>
    );
  },

  h1({ node: _node, className, children, ...props }) {
    return (
      <h1 className={cn('mt-4 mb-2 first:mt-0 text-xl font-semibold', className)} {...props}>
        {children}
      </h1>
    );
  },

  h2({ node: _node, className, children, ...props }) {
    return (
      <h2 className={cn('mt-4 mb-2 first:mt-0 text-lg font-semibold', className)} {...props}>
        {children}
      </h2>
    );
  },

  h3({ node: _node, className, children, ...props }) {
    return (
      <h3 className={cn('mt-4 mb-2 first:mt-0 text-base font-semibold', className)} {...props}>
        {children}
      </h3>
    );
  },

  h4({ node: _node, className, children, ...props }) {
    return (
      <h4 className={cn('mt-4 mb-2 first:mt-0 text-sm font-semibold', className)} {...props}>
        {children}
      </h4>
    );
  },

  h5({ node: _node, className, children, ...props }) {
    return (
      <h5 className={cn('mt-4 mb-2 first:mt-0 text-sm font-medium', className)} {...props}>
        {children}
      </h5>
    );
  },

  h6({ node: _node, className, children, ...props }) {
    return (
      <h6 className={cn('mt-4 mb-2 first:mt-0 text-sm font-medium text-muted-foreground', className)} {...props}>
        {children}
      </h6>
    );
  },

  ul({ node: _node, className, children, ...props }) {
    return (
      <ul className={cn('my-2 list-disc list-inside space-y-1', className)} {...props}>
        {children}
      </ul>
    );
  },

  ol({ node: _node, className, children, ...props }) {
    return (
      <ol className={cn('my-2 list-decimal list-inside space-y-1', className)} {...props}>
        {children}
      </ol>
    );
  },

  li({ node: _node, className, children, ...props }) {
    return (
      <li className={cn('leading-7', className)} {...props}>
        {children}
      </li>
    );
  },

  p({ node: _node, className, children, ...props }) {
    return (
      <p className={cn('my-2 leading-7', className)} {...props}>
        {children}
      </p>
    );
  },

  blockquote({ node: _node, className, children, ...props }) {
    return (
      <blockquote
        className={cn('my-3 border-l-2 border-border pl-4 italic text-muted-foreground', className)}
        {...props}
      >
        {children}
      </blockquote>
    );
  },

  table({ node: _node, className, children, ...props }) {
    return (
      <div className="ihub-scroll-thin my-3 overflow-x-auto rounded-lg border border-border">
        <table className={cn('w-full border-collapse text-sm', className)} {...props}>
          {children}
        </table>
      </div>
    );
  },

  th({ node: _node, className, children, ...props }) {
    return (
      <th className={cn('border-b border-border bg-muted px-3 py-2 text-left font-medium', className)} {...props}>
        {children}
      </th>
    );
  },

  td({ node: _node, className, children, ...props }) {
    return (
      <td className={cn('border-b border-border px-3 py-2 align-top', className)} {...props}>
        {children}
      </td>
    );
  },

  hr({ node: _node, className, ...props }) {
    return <hr className={cn('my-4 border-border', className)} {...props} />;
  },

  img({ node: _node, className, ...props }) {
    return <img className={cn('my-2 max-w-full rounded-lg border border-border', className)} {...props} />;
  },

  // remark-gfm 的任务列表复选框：内容不可信，只读展示
  input({ node: _node, checked, className }) {
    return <Checkbox checked={Boolean(checked)} className={className} />;
  },
};

export interface MarkdownProps {
  /** Markdown 原文，按不可信内容处理（不启用 rehype-raw）。 */
  content: string;
  /** 追加到根元素上的类名。 */
  className?: string;
}

export function Markdown({ content, className }: MarkdownProps) {
  if (!content) return null;

  return (
    <div className={cn('text-sm leading-7 text-foreground break-words', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {content}
      </ReactMarkdown>
    </div>
  );
}

export default Markdown;
