/** AGENT-CODE-HOOK | Remote Harness §12.26
 * Local installation diagnostics form a closed vocabulary. Never send paths,
 * exceptions, arguments or pairing data to the console or the cloud.
 */
const messages = {
  unsafe_launch_agents_dir: '请检查 ~/Library/LaunchAgents 的属主、链接及组或其他用户的写权限。',
  unsafe_unit_dir: '请检查 systemd/user 的目录属主、链接及组或其他用户的写权限。',
  unsafe_wants_dir: '请检查 systemd/user/default.target.wants 的属主、链接及组或其他用户的写权限。',
  startup_unavailable: '无法访问用户自启目录，请检查目录是否可用及当前用户的权限。',
  startup_conflict: '自启项已被其他配置占用，已保留原文件。请先检查冲突。',
  existing_install_options: '安装选项或授权范围与原设备不一致。请用原选项恢复，切勿重复配对。',
  occupied_manager:
    '管理程序路径已被占用，请核对原安装来源。若上次配对后中断，请使用已核实的原管理器执行 install。',
} as const;
export type StartupIssue = keyof typeof messages;

export class StartupError extends Error {
  constructor(
    readonly issue: StartupIssue,
    message: string = issue,
  ) {
    super(message);
  }
}

/** A failed login registration must never prompt the user to pair twice. */
export function startupHint(issue: StartupIssue) {
  const hint = messages[issue];
  if (issue === 'existing_install_options' || issue === 'occupied_manager')
    return issue + ' · ' + hint;
  return (
    issue +
    ' · ' +
    hint +
    ' 运行 status 确认配对。已配对请修复后用原管理器执行 install，卸载未完成则重试 uninstall。首次安装可选择 --no-startup。'
  );
}
