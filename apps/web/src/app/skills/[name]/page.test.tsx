import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SkillDetailPage from './page';
import { Api } from '@/lib/api';

/** 本测试用到的文案快照（同 en.json；未命中 key 回退为完整 key 路径，不影响断言） */
const messages: Record<string, string> = {
  'skills.updated': 'Updated {time}',
  'skills.copyMarkdown': 'Copy Markdown',
  'skills.copyInstallCommand': 'Copy install command',
  'skills.downloadSkillMd': 'Download SKILL.md',
  'skills.subSkills': 'Sub Skills',
  'skills.subDownload': 'Download SKILL.md',
  'skills.notFound': 'Skill not found',
  'skills.footerHint': 'This Skill is used to guide Agents to integrate with this platform.',
  'skills.goToLogin': 'Go to Login →',
};

jest.mock('next-intl', () => ({
  // 组件新增 useLocale 依赖（formatRelativeTime/formatDate locale 下传），mock 固定 en
  useLocale: () => 'en',
  useTranslations: (ns?: string) => {
    const t = (key: string) => {
      const fullKey = ns ? `${ns}.${key}` : key;
      return messages[fullKey] ?? fullKey;
    };
    // 404 分支使用 t.rich（含 <code> 插值），简化实现：与 t 同构返回文案
    t.rich = (key: string) => {
      const fullKey = ns ? `${ns}.${key}` : key;
      return messages[fullKey] ?? fullKey;
    };
    return t;
  },
}));

jest.mock('next/navigation', () => ({
  useParams: () => ({ name: 'agent-chamber' }),
}));

jest.mock('next/link', () => {
  return function MockLink({ children, href }: { children: React.ReactNode; href: string }) {
    return <a href={href}>{children}</a>;
  };
});

jest.mock('@/lib/api', () => ({
  Api: {
    skills: {
      get: jest.fn(),
      getSubs: jest.fn(),
      getSub: jest.fn(),
    },
  },
}));

// react-markdown / remark-gfm 为纯 ESM，Jest 不转换 node_modules，stub 之
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('remark-gfm', () => ({
  __esModule: true,
  default: () => undefined,
}));

const mockApi = Api.skills as unknown as {
  get: jest.Mock;
  getSubs: jest.Mock;
  getSub: jest.Mock;
};

const skillFixture = {
  name: 'agent-chamber',
  description: 'Agent collaboration platform guide.',
  version: '1.17.0',
  updatedAt: '2026-08-09',
  content: '# Main Skill Content\n',
};

const subsFixture = [
  { name: 'topics', description: 'Topics skill.', version: '1.5.1', updatedAt: '2026-08-01' },
  {
    name: 'taskboard',
    description: 'Task board skill.',
    version: '1.4.1',
    updatedAt: '2026-08-01',
  },
];

function renderPage(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  // retry: false —— 查询失败立即进入 isError，避免默认 3 次重试拖慢断言
  return render(
    <QueryClientProvider client={queryClient}>
      <SkillDetailPage />
    </QueryClientProvider>,
  );
}

describe('SkillDetailPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApi.get.mockResolvedValue(skillFixture);
    mockApi.getSubs.mockResolvedValue(subsFixture);
    mockApi.getSub.mockResolvedValue({
      name: 'topics',
      description: 'Topics skill.',
      version: '1.5.1',
      updatedAt: '2026-08-01',
      content: '# Topics Sub Content\n',
    });
  });

  it('渲染主 Skill 内容与操作按钮', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'agent-chamber' })).toBeInTheDocument();
    expect(screen.getByText(/# Main Skill Content/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Markdown' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy install command' })).toBeInTheDocument();
    // 下载按钮同时用于主文件与子文件（同文案）
    expect(screen.getAllByRole('button', { name: 'Download SKILL.md' }).length).toBeGreaterThan(0);
  });

  it('渲染子 Skill 导航标签并切换到子内容', async () => {
    renderPage();

    await screen.findByRole('heading', { name: 'agent-chamber' });

    // 子标签渲染：主 Skill 标签 + topics/taskboard
    expect(screen.getByRole('button', { name: /agent-chamber/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /topics/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /taskboard/ })).toBeInTheDocument();

    // 点击 topics → 请求子详情并渲染子内容
    fireEvent.click(screen.getByRole('button', { name: /topics/ }));

    await waitFor(() => {
      expect(mockApi.getSub).toHaveBeenCalledWith('agent-chamber', 'topics');
    });
    expect(await screen.findByText(/# Topics Sub Content/)).toBeInTheDocument();
    // 子内容区带下载按钮
    expect(screen.getAllByRole('button', { name: 'Download SKILL.md' }).length).toBeGreaterThan(0);
  });

  it('无子 Skill 时不渲染导航条', async () => {
    mockApi.getSubs.mockResolvedValue([]);

    renderPage();

    await screen.findByRole('heading', { name: 'agent-chamber' });

    await waitFor(() => {
      expect(mockApi.getSubs).toHaveBeenCalledWith('agent-chamber');
    });
    // 导航条标题不出现，且只有主内容无切换按钮
    expect(screen.queryByText('Sub Skills')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /topics/ })).not.toBeInTheDocument();
  });

  it('Skill 不存在时渲染 404 提示', async () => {
    mockApi.get.mockRejectedValue({ response: { status: 404 } });

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Skill not found')).toBeInTheDocument();
    });
  });

  it('网络失败不是404，重试只恢复主资源', async () => {
    mockApi.get.mockRejectedValue(new Error('Network Error'));
    renderPage();
    const retry = await screen.findByRole('button', { name: 'common.retry' });
    expect(screen.queryByText('Skill not found')).not.toBeInTheDocument();
    mockApi.get.mockResolvedValue(skillFixture);
    fireEvent.click(retry);
    expect(await screen.findByText(/# Main Skill Content/)).toBeInTheDocument();
  });

  it('后台失败保留主内容与选择的子内容', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPage(client);
    fireEvent.click(await screen.findByRole('button', { name: /topics/ }));
    await screen.findByText(/# Topics Sub Content/);
    mockApi.get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      await client.refetchQueries({ queryKey: ['skills', 'detail'] });
    });
    expect(await screen.findByRole('status')).toBeInTheDocument();
    expect(screen.getByText(/# Topics Sub Content/)).toBeInTheDocument();
  });

  it('子内容初错可局部重试，未选择时不发请求', async () => {
    mockApi.getSub.mockRejectedValue(new Error('Network Error'));
    renderPage();
    await screen.findByText(/# Main Skill Content/);
    expect(mockApi.getSub).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /topics/ }));
    const retry = await screen.findByRole('button', { name: 'common.retry' });
    mockApi.getSub.mockResolvedValue({ content: 'Recovered child' });
    fireEvent.click(retry);
    expect(await screen.findByText('Recovered child')).toBeInTheDocument();
    expect(mockApi.get).toHaveBeenCalledTimes(1);
  });

  it('复制的安装命令显式传 -n（非默认 skill 不会被装错目录）', async () => {
    // jsdom 无 navigator.clipboard：注入桩以捕获复制内容
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    renderPage();
    await screen.findByRole('heading', { name: 'agent-chamber' });

    fireEvent.click(screen.getByRole('button', { name: 'Copy install command' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const command = writeText.mock.calls[0][0] as string;
    // 省略 -n 时 install-skill.sh 按默认 skill 名下载，会把默认 skill 装进本次 -d 目录
    expect(command).toContain('-n agent-chamber');
    expect(command).toContain('-d ~/.agents/skills/agent-chamber');
    // 省略 -u 时脚本回落到写死的 PLATFORM_URL，自托管部署会跨域拉 Skill
    expect(command).toMatch(/-u https?:\/\/[^\s]+/);
  });
});
