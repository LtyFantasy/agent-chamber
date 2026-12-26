import { AC_PATHS } from '../../ui/ac-paths';

/** The small monochrome icon shares the same A silhouette without a runtime. */
export function GET() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-60 -60 120 120" fill="currentColor"><path fill-rule="evenodd" d="${AC_PATHS.outline}" opacity=".78"/><path d="${AC_PATHS.crown} ${AC_PATHS.bar}"/></svg>`;
  return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' } });
}
