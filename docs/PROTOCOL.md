# FastNote 协议规范

> 本文档描述服务端 `server/src/index.ts` 当前实际暴露的接口。与实现不一致时以源码为准。所有请求/响应 body 均为 JSON；除注册/登录外均需 `Authorization: Bearer <jwt>`。

## 1. 通用约定

- 传输：生产环境要求 HTTPS + WSS（见 `docs/DEPLOYMENT.md`），开发环境可用 HTTP/WS
- 编码：JSON 信封 + Base64 密文字符串（不是二进制帧）
- 认证：`Authorization: Bearer <jwt>`，JWT payload 仅含 `{ sub: user_id, username }`，7 天过期；WebSocket 通过 query 参数 `?token=<jwt>` 或同样的 Header 鉴权
- 时间：ISO 8601 字符串（`new Date().toISOString()`）
- 版本冲突：所有需要 `version` 的写接口，若请求 version 落后于服务端当前 version，返回 `409` + `{ error: 'version_conflict', server_version }`
- **没有** 请求限流 / 429、没有分页游标（`next_cursor` 恒为 `null`）、没有 prekey/X3DH 相关接口——这些均为早期设计草案中的内容，当前实现中不存在

## 2. 注册 / 登录 / 密钥

### POST `/api/v1/register`

```json
{
  "username": "alice",
  "password_proof": "<string>",
  "identity_pubkey": "<base64, 可选>",
  "exchange_pubkey": "<base64, 可选>",
  "vault_salt": "<string, 可选>"
}
```

- `username` / `password_proof` 必填，否则 `400`
- 用户名已存在 → `409 { error: 'username taken' }`

响应：

```json
{ "user_id": "uuid", "device_id": "uuid", "token": "<jwt>" }
```

> `device_id` 为每次注册随机生成，服务端**不持久化设备记录**（无 `devices` 表），仅在响应中返回。

### POST `/api/v1/login`

```json
{ "username": "alice", "password_proof": "<string>" }
```

校验失败（用户不存在或 proof 不匹配）→ `401 { error: 'invalid credentials' }`。成功响应同注册。

### GET `/api/v1/vault-salt?username=<username>`

用于云端保险库解锁时获取该账号绑定的 salt。无需鉴权头，但需精确用户名。

- 用户不存在 → `404 { error: 'user_not_found' }`
- 未设置过 salt → `404 { error: 'vault_salt_missing' }`
- 成功 → `{ "vault_salt": "<string>" }`

### PUT `/api/v1/vault-salt`（需鉴权）

```json
{ "vault_salt": "<string>" }
```

写入/更新当前账号的 vault salt，成功返回 `{ "ok": true }`。

### PUT `/api/v1/keys`（需鉴权）

```json
{ "identity_pubkey": "<base64>", "exchange_pubkey": "<base64>" }
```

用于注册后单独上传/轮换公钥（例如切换设备后重新生成密钥对）。返回 `{ "ok": true }`。

### GET `/api/v1/users/lookup?username=<username>`（需鉴权）

按用户名查找聊天对象的公钥。仅当对方已上传过 `exchange_pubkey` 才能查到，否则 `404`。

```json
{ "user_id": "uuid", "username": "bob", "exchange_pubkey": "<base64>" }
```

### GET `/api/v1/users/:id`（需鉴权）

同上，按 `user_id` 查找。

## 3. 笔记 / 表格 / 附件同步

同步粒度是**单个文档**（`note` / `table` 两种节点类型统一走同一套接口，用密文内部区分），**没有独立的 manifest/目录树接口**——每个节点自身的父子关系、排序都打包进该节点的密文里，一起同步。

### PUT `/api/v1/sync/notes/:noteId`（需鉴权）

```json
{
  "ciphertext": "<base64>",
  "version": 3,
  "content_hash": "<hex>",
  "base_version": 2
}
```

- `base_version`（可选）= 客户端这次编辑所基于的服务端版本（compare-and-set）。带该字段时，只要服务端当前 `version !== base_version` 且 `content_hash` 不同即判定为并发冲突（两台设备同时从 N 改到 N+1 也能被识别）；不带时沿用旧规则（请求 `version` 落后于服务端才冲突）。
- 冲突 → `409 { error: 'version_conflict', server_version, current: { note_id, ciphertext, version, content_hash, deleted, updated_at } }`，`current` 为服务端当前条目，客户端据此直接合并、无需再 pull。
- 客户端策略（`packages/sync`）：① 内容相同 → 直接采用服务端；② 文本笔记且本地保存有上次同步的 base 快照（`note_sync_base` 表）→ 用 diff-match-patch 做三方合并（两个方向回放必须都干净且结果一致），合并结果立即以新 base 再推一次；③ 其它（表格、无 base、改动重叠）→ **服务端版本成为正本**，本地改动另存为冲突副本（标题 `<原标题>（冲突副本 · <设备> · <时间>）`，密文内 `conflict_of` 指向正本 id，并作为普通节点同步到各设备），UI 通过左右对比视图合并后删除副本。
- 删除墓碑同样带 `base_version`；若被 409（对方在我们删除后又编辑过）则"编辑优先"：本地丢弃墓碑，由 pull 恢复带对方改动的笔记。
- 成功 → `{ "ok": true, "server_version": <n> }`；服务端保证 `version` 单调递增（取 `max(请求 version, 现有 version + 1)`），客户端应以 `server_version` 更新本地 `serverVersion`；`updated_at` 由服务端写入当前时间

### GET `/api/v1/sync/notes`（需鉴权）

一次性返回该账号名下**全部**笔记/表格密文条目（当前无分页/增量游标，`next_cursor` 恒为 `null`）：

```json
{
  "items": [
    {
      "note_id": "uuid",
      "ciphertext": "<base64>",
      "version": 3,
      "content_hash": "...",
      "deleted": false,
      "updated_at": "..."
    }
  ],
  "next_cursor": null
}
```

### PUT `/api/v1/sync/attachments/:attachmentId`（需鉴权）

```json
{
  "note_id": "uuid",
  "meta_ciphertext": "<base64>",
  "data_ciphertext": "<base64>",
  "version": 1,
  "deleted": false
}
```

冲突处理同笔记接口（比较 `version`）。

### GET `/api/v1/sync/attachments`（需鉴权）

返回该账号下全部附件密文条目（同样无分页）：

```json
{
  "items": [
    {
      "attachment_id": "uuid",
      "note_id": "uuid",
      "meta_ciphertext": "<base64>",
      "data_ciphertext": "<base64>",
      "version": 1,
      "deleted": false,
      "updated_at": "..."
    }
  ]
}
```

### PUT `/api/v1/sync/chat/:messageId`（需鉴权，聊天历史云同步）

```json
{
  "peer_id": "uuid",
  "direction": "out",
  "sent_at": "...",
  "ciphertext": "<base64，本地已用 notes_key 加密的消息信封，服务端原样存储、不解密>"
}
```

聊天消息视为不可变，没有版本号/冲突检测——每条消息只在本地首次标记为「未同步」时推送一次（`upsert` 按 `message_id` 去重，重复调用是幂等的）。

### GET `/api/v1/sync/chat`（需鉴权）

一次性返回该账号下**全部**聊天消息密文条目（无分页/增量游标）：

```json
{
  "items": [
    {
      "message_id": "uuid",
      "peer_id": "uuid",
      "direction": "in",
      "sent_at": "...",
      "ciphertext": "<base64>"
    }
  ],
  "deleted_peers": [
    { "peer_id": "uuid", "cleared_before": "<服务端删除时刻 ISO 时间>" }
  ]
}
```

客户端对本地已存在的 `message_id` 直接跳过、不覆盖（详见 `docs/DATABASE.md` §2.5）。这是登录云账号后能在新设备上看到历史聊天记录的机制；离线消息实时/补发投递仍走独立的 `message_queue` + WebSocket（见下）。

`deleted_peers`（旧版服务端没有该字段，客户端按空数组处理）列出在某台设备上被「永久删除」的会话：其余设备把本地该 `peer_id` 下 `sent_at <= cleared_before` 的消息及其附件硬删除。**每个标记在每台设备上只应用一次**（已应用的 `{peer_id: cleared_before}` 记在本地 `vault_meta.chat_delete_markers`）——`cleared_before` 是服务端时钟而 `sent_at` 来自发送方设备时钟，反复应用可能在对端时钟偏慢时误删新消息。

### DELETE `/api/v1/sync/chat/peers/:peerId`（需鉴权，永久删除单个会话）

删除该账号下此 `peer_id` 的全部消息密文和附件密文（含墓碑），并记录会话级清除标记（`chat_clears`），经上面的 `deleted_peers` 传播到同账号其它设备。返回：

```json
{ "ok": true, "messages": 12, "attachments": 3, "cleared_before": "..." }
```

只影响本账号的副本，对方账号的记录不受影响。`peerId` 为 `*` 返回 400。

### DELETE `/api/v1/sync/chat`（需鉴权，清空服务器聊天历史）

删除该账号在服务端的**全部**聊天消息密文和附件密文，返回体同上。与单会话删除的区别：

- **不向设备传播**——只记账号级标记（`peer_id = "*"`），不出现在 `deleted_peers` 里，各设备本地记录原样保留。
- 附件墓碑（已无密文的删除记录）保留，尚未同步的设备仍能据此清掉此前被删的附件。

### 清除标记对迟到推送的拦截

两个 DELETE 之后，`PUT /sync/chat/:messageId` 遇到 `sent_at <= cleared_before`、`PUT /sync/chat-attachments/:id` 遇到 `updated_at <= cleared_before`（取会话级与账号级标记中较新者）时返回 `{ "ok": true, "dropped": true }` 而不落库——删除时离线的设备之后补推旧数据不会让已删历史在服务端复活，客户端照常标记为已同步、不再重试。

### 笔记明文结构（加密前，由客户端自行约定，服务端不感知）

```json
{
  "title": "需求文档",
  "content": "# 标题\n\n正文...",
  "nodeType": "note",
  "parentId": "folder-uuid",
  "sortOrder": 100
}
```

## 4. 即时通讯（1:1）

### WebSocket

`wss://host/ws/v1?token=<jwt>`（或走 `Authorization` header 鉴权）。连接成功后客户端应立即发送一次 `ping`。服务端每个 `user_id` 只保留**最新一个**连接（新连接会替换旧连接在内存 Map 中的记录，不支持多设备同时在线接收推送）。

### 消息信封（客户端 → 服务端 → 对方，经 WebSocket）

```json
{
  "type": "message",
  "id": "msg-uuid",
  "to": "user-uuid",
  "sent_at": "2026-07-04T10:00:00Z",
  "payload": {
    "counter": 12,
    "nonce": "<base64>",
    "ciphertext": "<base64>"
  }
}
```

服务端收到后：写入 `message_queue`（供离线补拉）+ 若对方在线，追加 `from` / `from_username` 字段后原样转发：

```json
{
  "type": "message",
  "id": "msg-uuid",
  "from": "user-uuid",
  "from_username": "alice",
  "to": "user-uuid",
  "sent_at": "...",
  "payload": { "counter": 12, "nonce": "<base64>", "ciphertext": "<base64>" }
}
```

`payload` 用会话根密钥按 `counter` 派生的一次性 AES-GCM 密钥解密后，明文是 `ChatWirePayload`：

```json
{
  "v": 1,
  "body": "你好",
  "peerUsername": "bob",
  "attachments": [
    { "id": "att-uuid", "fileName": "photo.png", "description": "", "mimeType": "image/png", "size": 12345, "dataB64": "<base64>" }
  ],
  "status": "sent"
}
```

> 附件是**内嵌在聊天消息明文里**一起加密传输的（`dataB64` 直接放进 `attachments[]`），**不是**单独的附件同步接口——这与"笔记/表格附件走 `/api/v1/sync/attachments`"是两条完全独立的路径。

客户端收到并成功解密后，通过 WebSocket 回发 `delivery_ack`；当用户实际打开会话线程查看某条消息时，再额外回发 `read_ack`。服务端会把这两种 ack **原样转发**给原始发送者（把 `to` 换成转发对象、加上 `from` 字段标明是谁发来的 ack），发送者的客户端据此把本地那条**自己发出的**消息状态从 `sent` 推进到 `delivered`/`read`（`packages/im/src/index.ts` 的 `setOnDeliveryAck`/`setOnReadAck`；`packages/app/src/VaultApp.tsx` 的 `updateChatMessageStatus`，状态只会前进不会倒退）。收到 `delivery_ack` 时服务端还会顺手把这条消息从接收方的 `message_queue` 里删掉（此前只有走离线补拉 REST 接口才会 DELETE，实时推送成功的消息会永远留在队列里）：

```json
{ "type": "delivery_ack", "id": "msg-uuid", "to": "peer-uuid" }
{ "type": "read_ack", "id": "msg-uuid", "to": "peer-uuid" }
```

两者都是**明文控制帧、尽力而为、仅实时转发**：如果原发送者当前不在线，ack 会被直接丢弃（不会补投），发送者本地会一直停留在 `sent`/`delivered`，直到对方下次上线时又交换到新的 ack 才会更新——这与消息本身的 `message_queue` 离线补投设计不同，是刻意的简化取舍（读/送达回执本身没有内容需要保证送达，只是状态提示）。

### 已实现的 `type` 取值

| type | 方向 | 说明 |
|------|------|------|
| `ping` / `pong` | 客户端→服务端 / 服务端→客户端 | 心跳，服务端收到 `ping` 立即回 `pong` |
| `message` | 双向 | 聊天消息信封 |
| `delivery_ack` | 双向 | 收到并解密成功后回发给服务端；服务端转发给原发送者，并清理 `message_queue` |
| `read_ack` | 双向 | 用户实际查看该消息时回发；服务端转发给原发送者 |

> 早期草案中的 `prekey_bundle_request`/`prekey_bundle_response` **未实现**，服务端也没有对应的 `/api/v1/keys/bundle/:userId` 接口。

## 5. 离线消息补拉

### GET `/api/v1/messages/pending`（需鉴权）

返回当前账号收件箱中尚未 ack 的全部消息（按 `created_at` 升序，默认最多 100 条）：

```json
{
  "items": [
    {
      "id": "msg-uuid",
      "from_user": "user-uuid",
      "from_username": "alice",
      "payload": { "counter": 12, "nonce": "<base64>", "ciphertext": "<base64>" },
      "created_at": "..."
    }
  ]
}
```

### DELETE `/api/v1/messages/:id`（需鉴权）

客户端解密处理成功后调用，将该消息从 `message_queue` 中移除。返回 `{ "ok": true }`。若解密失败，客户端当前策略是**丢弃**（不重试、不删除），避免无限重试导致的死循环。

WebSocket 连接建立/`onopen` 时，以及此后每 15 秒，客户端会主动轮询一次 `/api/v1/messages/pending` 作为对推送丢失的兜底。

## 6. 健康检查

### GET `/health`

```json
{ "status": "ok" }
```

无需鉴权，用于容器编排/反向代理健康探测。

## 7. 错误响应约定

服务端所有错误响应均为 `{ "error": "<string>" }`，**没有**统一的机器可读 `code` 字段（早期草案中的 `UNAUTHORIZED`/`VERSION_CONFLICT`/`NOT_FOUND`/`RATE_LIMITED` 枚举未实现），客户端按 HTTP 状态码 + `error` 文本做展示映射（并经 `packages/i18n` 翻译为用户可读提示）。

| HTTP | 场景 |
|------|------|
| 400 | 缺少必填字段 |
| 401 | 未携带/无效 token，或用户名密码不匹配 |
| 404 | 用户/资源不存在，或对方尚未上传聊天公钥 |
| 409 | 用户名已被占用（注册），或笔记/附件版本冲突（同步） |
