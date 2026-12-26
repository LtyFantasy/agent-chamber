import * as fs from 'fs';
import * as path from 'path';
import * as entities from '../src/database/entities';

/**
 * 核对 TypeORM 扫描的每个文件与公共入口。一个文件可导出多张表，
 * 直接比对构造器，避免用源代码的排版推断实体是否已登记。
 */
export function expectEntityExports(): string[] {
  const directory = path.join(__dirname, '..', 'src', 'database', 'entities');
  const files = fs.readdirSync(directory).filter((file) => file.endsWith('.entity.ts'));
  expect(files.length).toBeGreaterThan(0);
  const barrel: Record<string, unknown> = entities;
  const names: string[] = [];

  for (const file of files) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const moduleExports = require(path.join(directory, file)) as Record<string, unknown>;
    // 保持原检查范围，排除实体模块一并导出的字符串、数组等常量。
    const classes = Object.entries(moduleExports).filter(
      ([, value]) => typeof value === 'function',
    );
    expect(classes.length).toBeGreaterThan(0);
    for (const [name, ctor] of classes) {
      expect(barrel[name]).toBe(ctor);
      names.push(name);
    }
  }

  // 保留重复名称，确保重名覆盖、漏登和额外导出均不能通过。
  const exportedNames = Object.keys(barrel).sort();
  expect(exportedNames).toEqual(names.sort());
  return exportedNames;
}
