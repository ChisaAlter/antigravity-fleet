# Whitehole / agy-captain Blind Relay (`relay/`)

零账号、零数据库、纯内存盲转发 WebSocket 中继服务。服务器不持有任何业务明文或加密会话密钥，仅通过 Ed25519 签名验证宿主机 `hostId` 归属（防蹭房劫持），并在桌面端与移动端之间转发端到端加密（Noise）二进制帧。

## 接口与端点

- `GET /ws?v=1&role=host_ctrl&hostId=<id>`：宿主机控制信道（首帧发送 Ed25519 `host_auth` JSON 帧完成鉴权）
- `GET /ws?v=1&role=host_data&hostId=<id>&connId=<id>`：宿主机按需拉起的单客户端数据通道
- `GET /ws?v=1&role=client&hostId=<id>&mode=<pair|connect>`：移动端连接入口（主机不在线时返回 WebSocket 关闭码 `4404`）
- `GET /healthz`：健康检查（返回当前在线主机数与活跃通道数）
- `GET /metrics`：运行指标 JSON（配置 `RELAY_METRICS_TOKEN` 后需携带 `Authorization: Bearer <token>`）

## 零明文推送唤醒网关（Push Wake）

配置环境变量即可启用零明文唤醒回调（仅透传 `{hostId, deviceId, pushToken, platform, category}`，严禁携带用户会话/代码明文）：

- `RELAY_PUSH_WEBHOOK_URL`（CLI `-push-webhook-url`）：推送网关地址（公网地址强制 `https://`）
- `RELAY_PUSH_WEBHOOK_TOKEN`（CLI `-push-webhook-token`）：可选 `Authorization: Bearer <token>`
- `RELAY_PUSH_TIMEOUT_MS`（CLI `-push-timeout-ms`）：HTTP 超时毫秒数（默认 `3000`）

## 本地运行与测试

```bash
go test -race ./...
go run ./cmd/relay-server -addr :8787
```

## Docker 一键自建

```bash
docker compose up -d --build
```

## Nginx / Caddy WSS 反向代理示例

### Caddy（自动 HTTPS）

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name relay.example.com;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
}
```
