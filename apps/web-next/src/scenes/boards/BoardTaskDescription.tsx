import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Task prose can link to a platform path or an explicit HTTP(S) page. It never embeds remote media. */
function taskLink(value: string, attribute: string) {
  if (attribute !== 'href' || /[\s\\]/u.test(value)) return '';
  if (/^\/(?!\/)/u.test(value) || /^https?:\/\//iu.test(value)) return value;
  return '';
}

export default function BoardTaskDescription({ children }: { children: string }) {
  return (
    <div className="min-w-0 space-y-2.5 [overflow-wrap:anywhere] [&_blockquote]:border-l [&_blockquote]:border-line [&_blockquote]:pl-3 [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_li]:ml-5 [&_ol]:list-decimal [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_td]:border [&_td]:border-line [&_td]:p-1 [&_th]:border [&_th]:border-line [&_th]:p-1 [&_ul]:list-disc">
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        urlTransform={taskLink}
        components={{
          a: ({ href, children }) =>
            href ? (
              <a
                href={href}
                className="text-teal-d underline underline-offset-2"
                target={href.startsWith('/') ? undefined : '_blank'}
                rel="noopener noreferrer"
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt }) => <span>{alt}</span>,
          pre: ({ children }) => (
            <pre className="chamfer-tr max-w-full overflow-x-auto bg-inverse px-3 py-2 font-mono text-code text-code-text">
              {children}
            </pre>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
