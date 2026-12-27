import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** 站点版本，存活探针与管理员更新检查必须使用同一个来源。 */
interface VersionInfo {
  /** 平台版本（monorepo 根 package.json version；解析失败兜底 'unknown'） */
  version: string;
  /** git short SHA（GIT_SHA 环境变量优先，其次 git rev-parse；均无则省略字段） */
  commit?: string;
}

/**
 * 从 startDir 向上最多 4 级查找 monorepo 根目录
 *（判定依据：package.json 的 name 为主仓名或 chamber 品牌名）。
 *
 * 兼容两种进程 cwd：生产/部署 = 仓库根（node apps/backend/dist/... 从根启动），
 * pnpm --filter 开发/测试 = apps/backend（向上两级命中根）。
 * chamber 快照仓经 oss-rebrand 改包名为 agent-chamber，docker 自部署链的
 * /health version 解析必须同时认两个品牌名（v1.57.3 冒烟实测 'unknown' 坑）。
 */
function findRepoRoot(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 4; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: string;
      };
      if (pkg.name === 'agent-chamber' || pkg.name === 'agent-chamber') return dir;
    } catch {
      /* 本级无 package.json 或不可解析，继续向上 */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 解析平台版本信息（进程启动时执行一次，结果缓存于控制器字段）。
 *
 * 单一事实来源 = monorepo 根 package.json 的 version——apps/* 子包 version 恒为
 * 1.0.0（不发版不维护），读子包会得到错误版本，勿用。
 *
 * commit 解析序：GIT_SHA 环境变量（CI/镜像构建注入）→ 仓库根执行
 * `git rev-parse --short HEAD` → 省略字段（如无 .git 的 docker 运行镜像）。
 */
export function resolveVersionInfo(): VersionInfo {
  const rootDir = findRepoRoot(process.cwd());
  let version = 'unknown';
  if (rootDir) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as {
        version?: string;
      };
      if (pkg.version) version = pkg.version;
    } catch {
      /* 读文件失败保持 unknown 兜底 */
    }
  }
  let commit = process.env.GIT_SHA?.trim() || undefined;
  if (!commit && rootDir) {
    try {
      commit =
        execSync('git rev-parse --short HEAD', {
          cwd: rootDir,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
          .toString()
          .trim() || undefined;
    } catch {
      /* 无 .git 环境（docker 运行镜像）省略 commit 字段 */
    }
  }
  return { version, commit };
}
