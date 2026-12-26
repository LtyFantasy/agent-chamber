import { downloadConnector } from '../../download';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ asset: string }> }) {
  return downloadConnector(request, (await context.params).asset, 'macos-arm64');
}
