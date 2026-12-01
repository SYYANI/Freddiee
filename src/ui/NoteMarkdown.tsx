import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { useMemo, type AnchorHTMLAttributes } from 'react'

type CitationHandler = (destination: string, title?: string) => void

function linkComponent(onCitation?: CitationHandler) {
  return function Link({ href, title, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>): JSX.Element {
    const citation = Boolean(href && /^readpaper:/i.test(href))
    return (
      <a
        {...rest}
        href={href}
        title={citation ? undefined : title}
        className={citation ? 'citation-link' : undefined}
        onClick={(event) => {
          event.preventDefault()
          if (href && citation) onCitation?.(href, title)
          else if (href && /^https?:/i.test(href)) void window.freddie.shell.openExternal(href)
        }}
      >
        {children}
      </a>
    )
  }
}

/** Markdown with GFM and math, as note previews render it. With `onCitation`, `readpaper://`
 * citation links are kept and open the cited passage. */
export function NoteMarkdown({ markdown, className, onCitation }: { markdown: string; className?: string; onCitation?: CitationHandler }): JSX.Element {
  const components = useMemo(() => ({ a: linkComponent(onCitation) }), [onCitation])
  return (
    <div className={`markdown ${className ?? ''}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={components}
        urlTransform={(url) => onCitation && /^readpaper:\/\//i.test(url) ? url : defaultUrlTransform(url)}>
        {markdown}
      </ReactMarkdown>
    </div>
  )
}
