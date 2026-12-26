/** SVG <title> is raw text in HTML; one composed string prevents SSR separator comments. */
export function SvgTitle({ text }: { text: string }) {
  return <title>{text}</title>;
}
