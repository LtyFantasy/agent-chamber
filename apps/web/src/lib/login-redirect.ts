/** 安全回跳实现已提升到 shared；保留旧 Web 的导入路径，行为与攻击矩阵不变。 */
export { LOGIN_PATH, buildLoginRedirect, resolveSafeNext } from '@agent-chamber/shared';
