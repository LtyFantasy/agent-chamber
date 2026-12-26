import { render, screen, waitFor } from '@testing-library/react';
import { MemoryBrowser } from '@hument/memory-browser';
import MemoryStarMap from '../src/scenes/memory/MemoryStarMap';
import { memoryProject } from './memory-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({ getAccessToken: () => 'token', refreshAccessToken: jest.fn() }),
}));
jest.mock('../src/theme/ThemeProvider', () => ({ useTheme: () => ({ themeRevision: 0 }) }));
jest.mock('../src/theme/resolve', () => ({ resolveColor: jest.fn(() => 'rgba(28, 198, 191, 1)') }));
jest.mock('@hument/memory-browser', () => ({
  MemoryBrowser: jest.fn(() => <div data-testid="hument-browser" />),
  projectGraph: jest.fn(() => ({
    spaceKey: 'space', nodes: [], clusters: [], links: [], totalNodes: 0, totalEdges: 0,
    omittedEdges: 0, partial: false, reasons: [], nextCursors: [],
  })),
}));

const browserMock = jest.mocked(MemoryBrowser);

beforeEach(() => {
  browserMock.mockClear();
  (window.requestAnimationFrame as jest.Mock).mockImplementation((callback: FrameRequestCallback) => { callback(0); return 1; });
});

it('mounts the vendor browser with the project, source and packaged assets', async () => {
  render(<MemoryStarMap project={memoryProject()} />);
  const host = screen.getByTestId('memory-star-map-host');
  expect(host).toBeInTheDocument();
  await waitFor(() => expect(browserMock).toHaveBeenCalledTimes(1));
  const props = browserMock.mock.calls[0][0];
  expect(props.projectId).toBe(memoryProject().id);
  expect(props.assetBase).toBe('/hument-workbench/assets/');
  expect(typeof props.source.readGraph).toBe('function');
  expect(typeof props.source.readRepresentation).toBe('function');
  // 调色板来自主题 token：墨青 a1 与空格分隔通道；hues 也必须随主题传入，否则星核/粒子落在内置色相。
  expect(props.theme).toMatchObject({
    a1: 'rgba(28, 198, 191, 1)', panel: '28 198 191',
    hues: { ghost: 178, deep: 178, quantum: 228, bio: 298 },
  });
});

it('explains the missing content permission instead of rendering an empty sky', () => {
  render(<MemoryStarMap project={memoryProject({ canReadContent: false })} />);
  expect(screen.getByText('星图不可用')).toBeInTheDocument();
  expect(screen.getByText(/只有治理元数据权限/)).toBeInTheDocument();
  expect(screen.queryByTestId('memory-star-map-host')).toBeNull();
  expect(browserMock).not.toHaveBeenCalled();
});

it('explains a local ledger or an unavailable engine without mounting the browser', () => {
  const local = render(<MemoryStarMap project={memoryProject({ engine: 'none' })} />);
  expect(screen.getByText(/本地账本，没有可投影的记忆引擎/)).toBeInTheDocument();
  local.unmount();
  render(<MemoryStarMap project={memoryProject({ engineAvailability: { engine: 'hument', available: false, reason: 'engine_identity_invalid' } })} />);
  expect(screen.getByText(/engine_identity_invalid/)).toBeInTheDocument();
  expect(browserMock).not.toHaveBeenCalled();
});
