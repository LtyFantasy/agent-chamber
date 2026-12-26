/** Keep favicon navigation on the browser's current origin, including Next's normalized dev host. */
export function GET() {
  return new Response(null, { status: 308, headers: { Location: '/favicon.svg' } });
}
