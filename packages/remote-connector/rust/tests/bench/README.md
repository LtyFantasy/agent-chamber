# Connector 成品对照

在每个目标系统上分别使用本机架构的 Node 1.118.0 SEA 和候选 Rust release 可执行文件。测试驱动需要 Python 3.11 以上、aiohttp 和 psutil。依赖范围写在 products.py 开头。已有隔离环境时可直接用 Python 运行。以下命令用 uv 在独立环境准备依赖，首次解析依赖需要访问软件包源。测量期间两个程序只使用临时回环服务。

```sh
uv --no-config --no-cache run --no-project products.py --node "/path/to/chamber-connector-1.118.0" --rust "/path/to/chamber-connector" --out result.json
```

Windows 用对应的绝对 .exe 路径。报告只写入尚不存在的文件。省去 `--out` 时，标准输出为完整 JSON，进度写至标准错误。单独指定 `--node` 或 `--rust` 可做单程序检查。加 `--idle 1 --warmup 1 --commands 5` 可快速验证环境。正式比较用同一台空闲设备和相同的驱动、依赖版本及默认参数。

## 测量顺序

- 默认每台设备跑一轮 Node、Rust、Rust、Node。`--cycles N` 重复该顺序。`--starts N` 在最后附加 N 轮只测启动和首次打开的样本。每次都新建独立 HOME、Windows 用户目录、XDG 目录、CODEX_HOME、工作区、状态目录和临时凭据。运行前台 pair 与 run，不安装启动项。
- 本地 HTTP 模拟浏览器批准固定项目申请，设备轮询后仅领取一次，凭据由设备生成。设备 WS 核对临时令牌并接收协议 v1 的 hello，回复 ready。另一个带独立临时令牌的本机 WS 通过 CHAMBER_CODEX_WS_URL 和 CHAMBER_CODEX_WS_TOKEN 接入，模拟 Codex App Server 0.179.0。目录里只有一个已加载线程、一轮带中文的历史。首次打开必须通过 thread/resume 回读该历史。普通命令只读会话，不发送提示或调用模型。
- `pair_total_ms` 含隔离终端准备和一秒的轮询间隔，使用 connector-open-v2 的结果横向比较。`hello_ms` 自启动全新 run 进程前计至收到 hello。`first_update_ms` 自同一起点计至收到首个会话快照。`ready_ms` 包含首次打开至 applied 回执。`first_open_ms` 只计首次打开。配对可能已预热程序文件。测试保留系统缓存，不代表重启系统后的第一次磁盘读取。
- 首次成功打开后等待 1 秒，再空闲 30 秒。每秒读取一次 Connector 进程的常驻集 RSS 和私有常驻集 USS，正常响应原生发现和设备心跳。无法读取 USS 时明确记录 null。CPU 统计单个前台进程的用户态与内核态时间之和，不计驱动和配对时的临时系统程序。接近计时分辨率的数值无法证明长期功耗。
- 预热 20 条，再连续执行 250 条 open，每次使用新的命令 ID，同时最多一条在途。每次必须看到原生 thread/read、顺序正确的同一会话快照、服务端流 ACK 和匹配的 applied 回执。回执延迟从发送命令前计至收到并核实回执。吞吐按整批墙钟计算，包含回环服务和本地持久化开销。发现重连、原生读取缺失、重复回执或超时即中止。
- `runs` 保存每次实测及帧和原生方法计数。`summary` 汇总每次空闲中位数、CPU 与吞吐，并单列各次命令的 p95。p95 / p99 使用最近秩。体积和 SHA-256 取自实际运行的成品文件。对照前核对成品摘要、负载、系统、依赖和运行顺序。

本测试覆盖固定 Codex 工作区中的前台设备协议和只读交互。占用不含真实原生服务、桌面 Bridge、另三家适配器的活动会话或外部 SDK。结果不能直接外推到模型生成速度或全量项目发现。
