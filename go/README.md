# Signet Go SDK

Go `1.27+` 的 Signet 可观测性 SDK（Metrics + Tracing + Logging + `/healthz`）。

**约 2 分钟完成接入。**

---

## 第 1 步：安装

```bash
go get github.com/built-by-sign/signet-sdk/go
```

## 第 2 步：初始化

```go
import signet "github.com/built-by-sign/signet-sdk/go"

obs, err := signet.InitFromEnv(signet.Config{
    ServiceName: "my-service",
})
if err != nil {
    return err
}
defer func() { _ = obs.Close() }()
```

## 第 3 步：配 `SIGNET_DSN`

```bash
SIGNET_DSN="https://<token>@otlp.signet.xyz"
```

> - 内网自签证书加 `?insecure=1`；本机 Agent 写 `http://127.0.0.1:14318`。
> - 本地开发不设 `SIGNET_DSN`，导出自动静默关闭。

## 第 4 步：接入日志 / HTTP / Kratos

- **日志**：`logger := slog.New(obs.WithLogging(slog.NewJSONHandler(os.Stdout, nil)))`
- **net/http**：见 [contrib/nethttp](contrib/nethttp/handler.go) 与 [standalone 示例](examples/standalone/README.md)
- **Go-Kratos**：见 [contrib/kratos](contrib/kratos/signet.go) 与 [go-kratos 示例](examples/go-kratos/README.md)

---

## 参数参考

### `SIGNET_DSN` 格式与查询参数

- 鉴权：`<token>@host` 默认发 `Authorization: Bearer <token>`；`<header>:<value>@host` 发自定义头（如 `x-api-key:<token>@host`）。

| Query 参数 | 说明 | 默认值 |
|---|---|---|
| `env` | 运行环境（未设时回退 `APP_ENV` → `NODE_ENV`） | — |
| `namespace` | 命名空间 `k8s.namespace.name`（K8s Pod 内自动探测；未设时平台兜底 `default`） | — |
| `insecure` | 设 `1` 跳过自签 TLS 校验（仅 `https` / `grpcs`） | `0` |
| `logs` | 设 `0` 关闭 OTLP 日志直推（Agent 已采 Docker 日志时防重复） | `1` |
| `metrics` | 设 `0` 关闭 Metrics 导出 | `1` |
| `traces` | 设 `0` 关闭 Tracing 导出 | `1` |
| `sample` | 头部采样率 `[0, 1]` | `1` |
| `log_level` | OTLP 日志最低级别（`debug` / `info` / `warn` / `error`） | `info` |
| `ca` / `ca_file` | 可选私有 CA（base64url PEM 或文件路径） | 系统 CA |

### 独立环境变量（均可选，优先级高于 DSN 同名项）

| 变量 | 说明 |
|---|---|
| `OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` | 独立指定 OTLP 地址（未用 `SIGNET_DSN` 时） |
| `SIGNET_OTLP_API_KEY` | Bearer Token（覆盖 DSN 鉴权） |
| `SIGNET_OTLP_INSECURE` | `true` 跳过自签 TLS 校验 |
| `SIGNET_OTLP_CA_CERT` | 内联 CA（原始 PEM / `\n` 单行 / base64） |
| `SIGNET_OTLP_CLIENT_CERT` / `SIGNET_OTLP_CLIENT_KEY` | 内联 mTLS 客户端证书与私钥 |
| `OTEL_EXPORTER_OTLP_CERTIFICATE` | CA 文件路径（另有 `*_CLIENT_CERTIFICATE` / `*_CLIENT_KEY`） |
| `OTEL_SERVICE_NAME` / `OTEL_SERVICE_VERSION` / `OTEL_ENVIRONMENT` | 服务名、版本、环境 |
| `SIGNET_METRICS_ENABLED` / `SIGNET_TRACING_ENABLED` / `SIGNET_LOGGING_ENABLED` | 信号独立开关 |
| `SIGNET_METRICS_PUSH_INTERVAL_MS` / `SIGNET_TRACING_SAMPLE_RATIO` / `SIGNET_LOGGING_LEVEL` | 推送间隔、采样率、日志级别 |

---

## 手动配置与平台部署

- 需完全代码显式配置时调用 [`signet.Init`](signet.go)（可用 `TLSConfigFromFiles` / `TLSConfigFromPEM` 构造自定义 TLS）。
- 平台部署与 Grafana 验证见 [Signet 部署指南](https://github.com/Built-by-Sign/Signet/blob/main/platform/README.md)。
- License: [MIT](../LICENSE)
