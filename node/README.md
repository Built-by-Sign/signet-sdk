# @built-by-sign/signet-sdk

Node.js `>= 22.15.0` 的 Signet 可观测性 SDK（Metrics + Tracing + Logging + `/healthz`）。

**约 2 分钟完成 NestJS 接入。**

---

## 第 1 步：安装

```bash
pnpm add @built-by-sign/signet-sdk
```

> 若 `pnpm-workspace.yaml` 限制了构建脚本，加一行 `protobufjs: true`。

## 第 2 步：改 `src/main.ts`

用 `withSignet` 包住 `NestFactory.create`，并删掉旧的 `app.enableShutdownHooks()`：

```ts
import { withSignet } from '@built-by-sign/signet-sdk/contrib/nestjs';

async function bootstrap() {
  const { app } = await withSignet(
    () => NestFactory.create(AppModule, { bufferLogs: true }),
    { serviceName: 'my-service' },
  );

  app.setGlobalPrefix('api');
  await app.listen(3000, '0.0.0.0');
}
bootstrap();
```

## 第 3 步：配 `SIGNET_DSN`

```bash
SIGNET_DSN=https://<token>@otlp.signet.xyz
```

> - 内网自签证书加 `?insecure=1`；本机 Agent 写 `http://127.0.0.1:14318`。
> - 本地开发不设 `SIGNET_DSN`，导出自动静默关闭。

## 第 4 步：验收

启动服务，发一条业务请求：
1. 控制台输出带 `service.name` 的 JSON 日志。
2. 等 **15 秒**，在 Grafana **Signet LGTM** 看板能看到该服务。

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

### `withSignet` 常用选项

| 选项 | 说明 | 默认值 |
|---|---|---|
| `serviceName` | 服务名（必填，或在 `OTEL_SERVICE_NAME` 中提供） | — |
| `serviceVersion` | 服务版本 | — |
| `mountHealthRoutes` | 挂载 `GET /healthz` 和 `GET /readyz` | `false` |
| `exitOnSignal` | 停机清理完后调用 `process.exit`（有 Bot polling 等常驻句柄时设 `true`） | `false` |
| `express.ignorePaths` | 跳过埋点的路径列表 | `['/healthz', '/readyz']` |
| `signet.forceContextManager` | 强制替换全局 OTel ContextManager（与 Sentry v9 共存时设 `true`） | `false` |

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
| `K8S_NAMESPACE_NAME` / `POD_NAMESPACE` | 命名空间（未设时平台归入 `default`） |
| `SIGNET_METRICS_ENABLED` / `SIGNET_TRACING_ENABLED` / `SIGNET_LOGGING_ENABLED` | 信号独立开关 |
| `SIGNET_METRICS_PUSH_INTERVAL_MS` / `SIGNET_TRACING_SAMPLE_RATIO` / `SIGNET_LOGGING_LEVEL` | 推送间隔、采样率、日志级别 |

---

## 按需展开

<details>
<summary>与 @sentry/nestjs v9+ 共存</summary>

把 `Sentry.init` 放进 `withSignet` 回调里并关闭 Sentry OTel：

```ts
const { app } = await withSignet(
  () => {
    Sentry.init({ dsn: process.env.SENTRY_DSN, skipOpenTelemetrySetup: true });
    return NestFactory.create(AppModule, { bufferLogs: true });
  },
  { serviceName: 'my-service', signet: { forceContextManager: true } },
);
```

</details>

<details>
<summary>Express / 纯 Node.js 接入</summary>

**Express：**
```ts
import { initFromEnv } from '@built-by-sign/signet-sdk';
import { createExpressMiddleware } from '@built-by-sign/signet-sdk/contrib/express';

const obs = initFromEnv({ serviceName: 'my-service' });
app.use(createExpressMiddleware({ scopeName: 'my-service' }));
process.once('SIGTERM', () => void obs.close());
```

**纯 Node / Worker：**
```ts
import { createJSONSink, initFromEnv } from '@built-by-sign/signet-sdk';

const obs = initFromEnv({ serviceName: 'my-worker' });
const logger = obs.withLogging(createJSONSink());
process.once('SIGTERM', () => void obs.close());
```

</details>

<details>
<summary>4 个常用增强 & 上线检查</summary>

1. **日志带 Trace ID**：NestJS 中用 `new Logger(XxxService.name)` 替代 `console.log`。
2. **业务错误码**：`recordAppError('E_CODE', err)`。
3. **Axios 透传**：`axios.interceptors.request.use(createAxiosTraceInterceptor({ allowedHosts: [/\.internal$/] }))`。
4. **`/readyz` 依赖检查**：`obs.healthHandler().register('db', () => dataSource.query('SELECT 1'))`。
5. **上线检查**：`Dockerfile` 用 Node `>= 22.15.0`；容器/PM2 停机宽限期设 **≥ 15–30s**。

</details>
