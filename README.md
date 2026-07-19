# AI Connect

本地代理转换器：把上游 HTTPS/HTTP/SOCKS5 代理转换为本地 HTTP 与 SOCKS5 代理服务，支持域名路由、上游池故障转移、PAC、网关自动检测、守护进程与 macOS 系统代理集成。

> 注：项目名为 `ai-connect`，但当前代码是通用本地代理，不含 LLM API 流量管理逻辑。如需面向多 LLM API 的 key 池/路由/计量能力，需在此基础上扩展。

## 功能

- **双协议本地监听**：HTTP 代理 `127.0.0.1:1080`、SOCKS5 代理 `127.0.0.1:1081`
- **多上游 + 故障转移**：上游池带健康检查，主用失败自动切备用
- **域名路由规则**：按 `*.example.com` / `example.com` 匹配，动作 `proxy` / `direct` / `reject`
- **PAC 支持**：远程 PAC URL 自动刷新
- **网关自动检测**：上游 URL 中 `{gateway}` 占位符自动替换为探测到的本机网关地址
- **守护进程**：`--daemon` 后台运行，`stop` / `status` 管理
- **macOS 系统代理**：`--system-proxy` 启动时自动配置系统代理，退出时还原
- **WebUI**（可选）：端口可配置
- **健康检查**：周期探测上游可用性，间隔与超时可配

## 依赖

- [Bun](https://bun.sh/) 运行时
- 单运行时依赖：`yaml`（配置解析兜底）

## 快速开始

```bash
bun install
bun start
# 或守护进程
bun run src/index.ts --daemon
bun run src/index.ts status
bun run src/index.ts stop
```

## 命令行参数

```
--config <path>       指定配置文件路径 (默认: ./config.yaml)
--port <number>       HTTP 代理端口 (默认: 1080)
--socks-port <number> SOCKS5 代理端口 (默认: 1081)
--upstream <url>      上游代理地址
--daemon              以守护进程模式运行
--system-proxy        启动时自动配置系统代理
--log-level <level>   日志级别 (默认: info)
--help                显示帮助信息
```

子命令：`stop` / `status` / `guide`（打印 git/浏览器代理配置指引）。

## 配置

配置文件 `config.yaml`（默认 gitignore，因可能含上游凭证）。顶层键：

| 键                              | 说明                                              |
| ------------------------------- | ------------------------------------------------- |
| `listen.http` / `listen.socks5` | 本地监听 host/port                                |
| `upstreams`                     | 上游代理列表，`name` + `url`，按顺序故障转移      |
| `upstream`                      | 单上游简写                                        |
| `pac` / `pac_refresh_interval`  | PAC URL 与刷新间隔                                |
| `auth`                          | 入站代理认证                                      |
| `rules`                         | 路由规则列表                                      |
| `default_action`                | 未命中规则时的动作：`proxy` / `direct` / `reject` |
| `daemon`                        | `log_file` / `pid_file` 路径                      |
| `log`                           | `level` / `retention_hours`                       |
| `system_proxy`                  | `bypass` 域名列表                                 |
| `health_check`                  | `enabled` / `interval` / `timeout`                |
| `webui`                         | `port`                                            |

### 上游 URL 格式

```
http://[user:pass@]host:port
https://[user:pass@]host:port
socks5://[user:pass@]host:port
```

`{gateway}` 占位符会被替换为探测到的本机默认网关地址，用于内网代理自动发现。

### 路由规则

```yaml
rules:
  - name: google
    match: "*.google.com"
    action: proxy
  - name: google-root
    match: "google.com"
    action: proxy
default_action: direct
```

## 让其他工具走 AI Connect

```bash
git config --global http.proxy http://127.0.0.1:1080
git config --global --unset http.proxy

export HTTPS_PROXY=http://127.0.0.1:1080 HTTP_PROXY=http://127.0.0.1:1080
export ALL_PROXY=socks5://127.0.0.1:1081

open -a "Google Chrome" --args --proxy-server="http://127.0.0.1:1080"
```

运行 `bun run src/index.ts guide` 可打印完整指引。

## 开发

```bash
bun test
bun run src/index.ts --log-level debug
```

源码结构（`src/`）：

| 文件                               | 职责                               |
| ---------------------------------- | ---------------------------------- |
| `index.ts`                         | 入口，启动各服务                   |
| `cli.ts`                           | 命令行解析与子命令                 |
| `config.ts`                        | 配置加载与校验                     |
| `http-proxy-server.ts`             | HTTP/HTTPS 代理（含 CONNECT 隧道） |
| `socks5-proxy-server.ts`           | SOCKS5 代理                        |
| `upstream-pool.ts`                 | 上游池与故障转移                   |
| `health-checker.ts`                | 上游健康检查                       |
| `route-engine.ts`                  | 路由规则匹配                       |
| `pac-engine.ts`                    | PAC 解析                           |
| `gateway-detection.ts`             | 本机网关探测                       |
| `system-proxy-manager.ts`          | macOS 系统代理配置                 |
| `daemon-manager.ts`                | 守护进程管理                       |
| `webui-server.ts` / `webui-spa.ts` | WebUI                              |
| `logger.ts`                        | 日志                               |

## License

MIT License — 详见 [LICENSE](LICENSE)。

Copyright (c) 2026 pr9898
