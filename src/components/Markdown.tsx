import { PreviewContext, type PreviewInteraction } from '../preview-context';
import { richMarkdown, localMediaKind } from '../markdown-rich';
import { CodePreview } from './CodePreview';
import { mathDelimiters } from '../markdown-source';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import 'highlight.js/styles/github-dark.css';
import { CopyButton } from './CopyButton';
import { MediaImage, MediaVideo, useMediaViewer } from './MediaViewer';
import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
function plain(node: any): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(plain).join('');
  return node?.props ? plain(node.props.children) : '';
}
function MediaLink({ node, ...props }: any) {
  const viewer = useMediaViewer();
  const kind = localMediaKind(props.href || '');
  function hasImage(child: any): boolean {
    return child.tagName === 'img' || child.children?.some(hasImage);
  }
  // Separate the link action so an image button is never nested inside it.
  const linkedImage = node?.children?.some(hasImage);
  const link = (
    <a
      {...props}
      target={kind ? undefined : '_blank'}
      rel="noopener noreferrer"
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        if (viewer?.openLink(props.href || '')) event.preventDefault();
      }}
    >
      {linkedImage ? (
        <span aria-label={viewer?.zh ? '打开链接' : 'Open link'}>↗</span>
      ) : (
        props.children
      )}
    </a>
  );
  if (linkedImage)
    return (
      <>
        {props.children}
        {link}
      </>
    );
  if (!kind) return link;
  return (
    <span className="inline-media">
      {kind === 'video' ? (
        <MediaVideo src={props.href} name={plain(props.children) || props.href} />
      ) : (
        <audio controls preload="metadata" src={props.href} />
      )}
      {link}
    </span>
  );
}
function Code({ children }: any) {
  const interaction = React.useContext(PreviewContext);
  const visual = /language-(html|html-preview|svg|mermaid|chart)(?:\s|$)/.test(
    children?.props?.className || '',
  );
  return (
    <div className="code-block">
      {!visual && (
        <div className="code-bar">
          <span>{children?.props?.className?.match(/language-([^\s]+)/)?.[1] || 'code'}</span>
          <CopyButton
            label={interaction.zh ? '复制代码' : 'Copy code'}
            text={() => plain(children)}
            zh={interaction.zh}
            showText
          />
        </div>
      )}
      {visual ? (
        <CodePreview
          source={plain(children)}
          code={children}
          language={
            /language-chart(?:\s|$)/.test(children?.props?.className || '')
              ? 'chart'
              : /language-mermaid(?:\s|$)/.test(children?.props?.className || '')
                ? 'mermaid'
                : /language-svg(?:\s|$)/.test(children?.props?.className || '')
                  ? 'svg'
                  : 'html'
          }
        />
      ) : (
        <details className="code-source" open>
          <summary>代码 / Code</summary>
          <pre>{children}</pre>
        </details>
      )}
    </div>
  );
}
// react-markdown's synchronous export is a pure parser/renderer (no hooks).
// Cache its element tree, not mounted component state. Bound both count and source bytes.
const parsed = new Map<string, React.ReactElement>();
let cachedChars = 0;
const options = {
  remarkPlugins: [remarkGfm, remarkMath, richMarkdown],
  rehypePlugins: [
    [rehypeKatex, { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 200 }],
    rehypeHighlight,
  ],
  components: {
    pre: Code,
    a: MediaLink,
    img: ({ node: _node, ...props }: any) => <MediaImage {...props} />,
    blockquote: ({ node, children, ...props }: any) => (
      <blockquote {...props}>
        {(props['data-speaker'] || node?.properties?.dataSpeaker) && (
          <div className="speaker-label">
            {String(props['data-speaker'] || node?.properties?.dataSpeaker)}
          </div>
        )}
        {children}
      </blockquote>
    ),
  },
};
export const Markdown = React.memo(function Markdown({
  text,
  live = false,
  interaction,
}: {
  text: string;
  live?: boolean;
  interaction?: PreviewInteraction;
}) {
  let tree = live ? undefined : parsed.get(text);
  if (tree) {
    parsed.delete(text);
    parsed.set(text, tree);
  } else {
    tree = ReactMarkdown({ ...options, children: mathDelimiters(text) } as Parameters<
      typeof ReactMarkdown
    >[0]);
    if (!live && text.length <= 250000) {
      parsed.set(text, tree);
      cachedChars += text.length;
      while (parsed.size > 96 || cachedChars > 2000000) {
        const oldest = parsed.keys().next().value!;
        cachedChars -= oldest.length;
        parsed.delete(oldest);
      }
    }
  }
  return (
    <PreviewContext.Provider value={interaction || {}}>
      <div className="markdown">{tree}</div>
    </PreviewContext.Provider>
  );
});
