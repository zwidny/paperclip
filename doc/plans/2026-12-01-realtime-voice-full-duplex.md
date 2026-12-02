# 实时全双工语音（直连 Sophon）实施计划

日期：2026-12-01
状态：主方案（备选：qwen-audio-agent 网关，见 §12）

## 1. 目标

在 Paperclip 的任务/agent 对话里提供**全双工实时语音**：用户直接说话即可对话，语音模型实时回应；对话过程中模型**自主调用 Paperclip 干活**（创建任务 → 执行 → 自然播报结果）。

形态：

```text
浏览器语音面板 ⇄ Paperclip server（WS 代理 + 编排）⇄ Sophon Realtime（118:8005）
                                   │
                                   └─ 工具：spawn_task / get_task_status / cancel_task / respond_permission
                                        → 现有 issue_comments + heartbeat run 链路
```

不做：电话/PSTN、数字人渲染、把语音接进 adapter model picker（runner 明确 audio=false）。

## 2. 已验证的事实

### 2.1 Sophon 协议（已用真机联调核对）

```text
端点     ws://192.168.1.118:8005/v1/realtime（vLLM，模型 /data/models/Sophon-Realtime-32B-Flash-bf16）
方言     OpenAI Realtime GA
        （shared/realtime-models/gpt-live.mjs:3「Its WS endpoint speaks the GA dialect」）
采样率   输入 16000（session.created 的 audio.input.sample_rate_hz）
        输出 24000（response.output_audio.delta 的 sample_rate_hz）
        ⚠ qwen 的 provider 声明输入 24k 是错的；发 24k 时 VAD 完全不触发
VAD      server_vad（server 端）
输入转写 不可用：session 接受 input_audio_transcription 并回显，但
        实际只回 transcript:""，从不产出 input_audio_transcription.completed
        → 审计只能用模型输出转写
输出转写 可用：response.output_audio_transcript.delta/done
播放回执 可用：delta.metadata.playback.{generated_ms,sent_ms,played_ms,committed_ms}
打断     overlap_policy=barge_in_on_speech；silence/noise 的新输入会
        产生 overlap.decision{action:"drop",reason:"silence_or_noise"}
        并发起 turn_detected 取消当前回复
```

联调记录（2026-12-01，真人声 4.5s）：

```text
持续发送音频（人声 4.5s + 静音垫底）时：
  speech_started(0ms) → speech_stopped(1440ms) → committed → response.created
  → output_audio_transcript "你好，我是 Paperclip" → audio.delta 318KB → response.done(completed)
只发人声、随后停止发送时：
  静音被当成新输入 → overlap.decision(drop/silence_or_noise) → response.done(cancelled, turn_detected)
→ 前端必须持续发送音频帧（真实麦克风本来如此），不能「说完就停」
```

直连必须处理的 3 个 Sophon 特化（qwen 仓库 `createSophonProtocol()` 是现成参考）：

```text
1. function name 出现在 response.output_item.*，不在 response.function_call_arguments.done
   → 在 output_item 上记录 call_id → name，落到 arguments.done 时补齐
2. response.create 拒绝 generation overrides（instructions/tools/voice/temperature/conversation）
   → instructions 要作为 conversation item 发（type: message, role: user, input_text）
   → 只发 { type: "response.create" } 或只带非拒绝字段
3. 输入/输出都是 24k PCM16
```

### 2.2 Paperclip 现有能力

```text
WS 服务端        setupLiveEventsWebSocketServer(server, db, {...})（server/src/index.ts:1098）
                 upgrade 鉴权 authorizeUpgrade（server/src/realtime/live-events-ws.ts:141）
                 支持 local board actor 与 agent actor
前端同源 WS      buildSameOriginWebSocketUrl("/api/companies/:id/events/ws")（LiveUpdatesProvider.tsx:2645）
消息             issue_comments（issues.conversationAgentId 即 agent 对话）
发评论唤醒       routes/issues.ts:19599-19613（addComment + enqueueFastResponse）
run 状态         GET /api/companies/:cid/heartbeat-runs（agents.ts:7266）
agent 回复       issue_comments（listComments）
实时推送         activity.logged（issue.comment_added）→ 前端失效重取
```

## 3. 架构

```text
┌─────────────── 浏览器 ───────────────┐
│ RealtimeVoicePanel                   │
│  · mic → PCM16@24k → audio.append    │
│  · audio.delta → 播放队列             │
│  · 打断：response.cancel              │
└──────────────┬───────────────────────┘
               │ WS /api/companies/:cid/voice/realtime（同源，cookie 鉴权）
┌──────────────▼───────────────────────┐
│ Paperclip server                      │
│  voice-realtime-ws.ts   WS 代理       │
│  realtime-session.ts    会话编排      │
│    ├─ session.update（instructions+tools+voice+server_vad）│
│    ├─ Sophon 特化（call_id→name、strip overrides）         │
│    ├─ function_call → 工具执行 → function_call_output     │
│    └─ run 完成 → conversation.item.create + response.create│
│  voice-task-bridge.ts  工具实现（直接调服务层，不走 HTTP） │
└──────────────┬───────────────────────┘
               │ WS
┌──────────────▼───────────────────────┐
│ Sophon Realtime（118:8005）           │
└──────────────────────────────────────┘
```

关键决策：

```text
D1  不引入 qwen 网关；Paperclip 自己持有 Sophon WS 连接（服务端）
D2  会话状态 per-connection，不落库（录音不落盘）
D3  工具执行直接调 Paperclip 服务层（svc.addComment / heartbeat），不走 HTTP 自调用
D4  任务结果以 conversation item 注入 Sophon，让它自然播报；不做「固定文案朗读」
D5  只播「完成/失败/需要审批」，进度不播（避免打断对话）
```

## 4. Phase 1：服务端代理与 session 编排（3-4 天）

### 改动

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `server/src/realtime/voice-realtime-ws.ts` | 新增 | WS 服务端；upgrade 复用 `authorizeUpgrade`；连 Sophon；双向转发 + 拦截 |
| `server/src/services/voice/realtime-session.ts` | 新增 | 每连接的 session 编排：配置、Sophon 特化、工具循环、播报 |
| `server/src/services/voice/sophon-protocol.ts` | 新增 | 3 个特化（call_id→name、strip overrides、24k 常量） |
| `server/src/index.ts` | 改动 | 挂载 `setupVoiceRealtimeWebSocketServer(server, db, {...})` |
| `packages/shared/src/constants.ts` | 改动 | 语音工具名常量（与服务端共享） |

### session 配置（发给 Sophon 的 session.update）

```jsonc
{
  "type": "session.update",
  "session": {
    "modalities": ["text", "audio"],
    "instructions": "<Paperclip 语音助手系统提示：中文、简洁、需要干活时调用工具>",
    "voice": "chelsie",
    "input_audio_format": "pcm16",
    "output_audio_format": "pcm16",
    "input_audio_transcription": { "model": "whisper-1" },   // 若 Sophon 支持
    "turn_detection": { "type": "server_vad" },
    "tools": [ /* 见 Phase 2 */ ],
    "tool_choice": "auto"
  }
}
```

### 验收

```sh
# 1) 建立 WS（用 board cookie）
websocat "ws://localhost:3100/api/companies/<CID>/voice/realtime" \
  -H "Cookie: <board session>"
# 期望：连上；服务端发 session.update 后收到 session.updated

# 2) 发一段静音 PCM（24k mono 16bit，base64）
{"type":"input_audio_buffer.append","audio":"<base64>"}
{"type":"input_audio_buffer.commit"}   # 若不走 server_vad
# 期望：收到 response.created / audio.delta（有音频数据）

# 3) 未登录访问
websocat "ws://localhost:3100/api/companies/<CID>/voice/realtime"
# 期望：upgrade 被拒（401/403）
```

## 5. Phase 2：工具与结果播报（3-4 天）

### 工具定义（function schema，随 session.update 下发）

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `spawn_task` | `instruction`（必填）、`title?` | 在目标 conversation issue 发用户评论 → 唤醒 agent → 返回 `{ taskId, runId }` |
| `get_task_status` | `taskId` | 查 run 状态 → `{ state, summary? }` |
| `cancel_task` | `taskId` | 取消 run |
| `respond_permission` | `taskId`、`decision` | 通过/拒绝审批 |

### 执行与播报

```text
function_call（Sophon 在 output_item 给 name）
  → voice-task-bridge 执行
  → conversation.item.create { type: "function_call_output", call_id, output: "<json>" }
  → response.create（不带 overrides，见 Sophon 特化 2）

run 完成（服务端订阅 activity.logged / 轮询 run）
  → conversation.item.create {
      type: "message", role: "user",
      content: [{ type: "input_text", text: "任务「X」完成。结果：……" }]
    }
  → response.create（让模型用自己的话播报）
```

播报策略（要点）：

```text
· 只在终态（succeeded/failed/needs_approval）注入，进度不注入
· 每个 taskId 只播一次（服务端记录）
· 用户正在说话时不插入（等 turn 结束或 response.done）
· 打断后不重播
```

### 验收

```sh
# 用伪造的 function_call 测工具链（不依赖真实语音）
# 在 WS 里发（模拟模型）：
{"type":"response.function_call_arguments.done","call_id":"c1","name":"spawn_task","arguments":"{\"instruction\":\"列出今天的任务\"}"}
# 期望：服务端创建评论/唤醒 run，回 function_call_output；Paperclip 里出现该 issue 的评论
```

## 6. Phase 3：前端语音面板（3-4 天）

### 改动

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `ui/src/components/voice/RealtimeVoicePanel.tsx` | 新增 | 浮层：连接状态、波形、静音、结束、任务卡 |
| `ui/src/lib/voice-realtime-client.ts` | 新增 | WS 客户端、session 消息、打断、断线重连 |
| `ui/src/lib/pcm-audio.ts` | 新增 | getUserMedia + AudioWorklet → PCM16@24k；播放队列 |
| `ui/src/components/task-chat/TaskChatComposer.tsx` | 改动 | 加「语音」按钮（不改变 onSubmit 契约） |
| `ui/src/pages/IssueDetail.tsx` / `AgentChat.tsx` | 改动 | 挂面板入口（对话页） |

### 验收

```text
1. 对话页点「语音」→ 允许麦克风 → 说「你好」→ 1s 内听到回复
2. 回复中途开口 → 回复停止（response.cancelled / 播放队列清空）
3. 说「帮我列出今天的任务」→ 面板出现任务卡（running → done）→ 语音播报结果
4. 拒绝麦克风 → 明确错误提示；WS 断开 → 自动重连（有上限）
```

## 7. Phase 4：多用户 / 安全 / 运维（2-3 天）

```text
多用户     每个 board 会话一条独立 WS（Paperclip 自己管，无 qwen 的 owner 限制）
安全       upgrade 用 authorizeUpgrade（board/agent），只允许公司成员；
           Sophon 只从服务端连（118 内网，浏览器不可达）
并发      每用户最多 1 路语音；超限返回 429；空闲超时断开
日志       只记录会话元数据（时长/工具调用/错误），不存音频
回滚       `PAPERCLIP_VOICE_REALTIME_ENABLED=0` 关闭面板与端点
```

## 8. 配置清单

| 位置 | 变量 | 说明 |
| --- | --- | --- |
| Paperclip server | `PAPERCLIP_SOPHON_REALTIME_URL` | 默认 `ws://192.168.1.118:8005/v1/realtime` |
| Paperclip server | `PAPERCLIP_SOPHON_REALTIME_MODEL` | `/data/models/Sophon-Realtime-32B-Flash-bf16` |
| Paperclip server | `PAPERCLIP_VOICE_REALTIME_ENABLED` | 总开关 |
| Paperclip server | `PAPERCLIP_VOICE_REALTIME_VOICE` | `chelsie` |
| Paperclip UI | `VITE_VOICE_REALTIME_ENABLED` | 面板开关 |
| 118 | （已有） | Sophon `:8005/v1/realtime` |

## 9. 风险与回滚

```text
Sophon 单实例并发     118:8005 若限制并发，需要排队；先测实际并发上限
跨网延迟              207 → 118（同机房/局域网）
打断竞态              晚到 response.done、重复播报、用户插话 —— 服务端按 taskId 去重 + 只在安全窗口注入
长任务                spawn_task 立即返回，靠 get_task_status 与完成播报；不阻塞对话
安全                  麦克风权限、WS 鉴权、Sophon 不暴露给浏览器、不存音频
回滚                  env 开关关闭端点与面板；不影响现有文本聊天
```

## 10. 范围外

```text
电话/PSTN（chat_voice_* 的 phone 模式保持现状）
数字人渲染
替换现有 Speko 通话（可并存）
把语音模型接进 Paperclip 的 adapter/model picker（runner audio=false）
```

## 11. 与「qwen 网关」方案的关系（备选）

原 qwen 网关方案（Paperclip 作为 BackendPort adapter）保留为备选：

```text
优点：编排层现成（安全插话窗口、renewable claim、多 provider 抽象）
缺点：多一个进程 + 要维护 qwen fork + 两套任务模型
```

若直连方案在「播报竞态」上踩坑过多，可回退到 qwen 方案（adapter 兼容两者，见原计划）。

## 12. 手动验证清单（真实浏览器）

前提：服务端 `PAPERCLIP_VOICE_REALTIME_ENABLED=1`，UI 构建时 `VITE_VOICE_REALTIME_ENABLED=true`。

```text
1  打开任一对话页
   期望：composer 上方出现「语音」按钮（没有则先查两个开关）

2  点开按钮 → 允许麦克风
   期望：面板状态变为「正在聆听」

3  说「你好」
   期望：约 1 秒内听到回复；面板出现回复文本；状态在「思考/播报」间切换
   注意：用户语音的转写预期为空（Sophon 不产出输入转写），不要把它当故障

4  回复播报中途开口说话
   期望：播报立即停止（response.cancel），面板回到聆听
   再点「停止播报」按钮，验证同一条路径

5  说「帮我创建一个任务，标题叫测试」
   期望：面板出现「正在创建任务…」→ Paperclip 的该对话出现一条评论并开始执行
   → 任务完成后语音播报结果，工具提示消失

6  点「静音」后说话
   期望：不产生新回复；连接保持；取消静音后恢复正常
   （静音期间仍持续发送静音帧，这是有意设计）

7  浏览器拒绝麦克风权限
   期望：面板显示明确的权限错误，不是静默失败

8  断开服务端（重启 dev server 或断网）
   期望：面板显示「正在重新连接…」，按 0.5s/1s/2s 重试
   连续 3 次失败 → 显示连接错误

9  按 Esc 或点「结束」
   期望：面板关闭，麦克风释放（浏览器标签页的录音指示消失）
```

已知限制（不是缺陷）：

```text
· 用户语音转写为空：Sophon 接受 input_audio_transcription 配置但不产出
· 打断阈值 0.02 RMS × 3 帧是经验值，外放回声大时可能误触发
· 两个开关分别是构建期（VITE_）与运行期（PAPERCLIP_），UI 开而服务端关时
  只能在连接失败后提示，没有预检端点
```

## 13. HTTPS 入口（getUserMedia 的前提）

`navigator.mediaDevices.getUserMedia` 只在安全上下文可用；纯 `http://<ip>:3100`
下浏览器不授予麦克风，面板会一直停在错误态。因此部署必须走 HTTPS。

t207 的 443 已由 qwaudio 站点占用（`https://10.126.126.207/` → `127.0.0.1:3101`），
Paperclip 用独立端口，不动那个站点：

```text
入口      https://10.126.126.207:8443
          https://192.168.1.207:8443      （同一 server block，两个 IP 都在本机）
反代      127.0.0.1:3100（docker 的 3100 映射）
配置      /etc/nginx/conf.d/paperclip.conf
证书      /root/paperclip-certs/{server.crt,server.key}
          SAN = IP:10.126.126.207, IP:192.168.1.207
签发      复用 /root/qwaudio/certs 的 CA（已导入该根证书的浏览器直接信任新证书）
防火墙    firewall-cmd --permanent --add-port=8443/tcp
WS        proxy_set_header Upgrade / Connection（复用 qwaudio.conf 的
          $connection_upgrade map）；read/send timeout 3600s；buffering off
```

前端不需要改：`buildSameOriginWebSocketUrl` 用 `location.protocol` 和
`location.host`（含端口），所以 https 页面自动得到 `wss://<host>:8443/...`。

重签证书（IP 或有效期变化时）：

```sh
cd /root/paperclip-certs
openssl req -new -newkey rsa:2048 -nodes -keyout server.key -out server.csr -config san.cnf
openssl x509 -req -in server.csr -CA /root/qwaudio/certs/ca.crt \
  -CAkey /root/qwaudio/certs/ca.key -CAserial /root/qwaudio/certs/ca.srl \
  -out server.crt -days 825 -sha256 -extensions v3 -extfile san.cnf
nginx -t && systemctl reload nginx
```

注意：`PAPERCLIP_PUBLIC_URL` 仍是 `http://192.168.1.207:3100`，只影响服务端
生成的绝对链接（邀请、邮件等），不影响语音的 WS（浏览器用 location 拼）。若要
一致，把它改成 `https://192.168.1.207:8443`（只能选一个 IP）。

## 14. 与真实上游对齐的协议结论（2026-12-02 实测）

来源：118 上 `duplex.py` 源码 + WebSocket probe 实测。

### 14.1 输入音频必须 f32le / 16 kHz

```python
# duplex.py prepare_append()
if payload.get("format") != "pcm_f32le" or payload.get("sample_rate_hz") != 16000:
    raise ValueError("Sophon duplex requires normalized 16 kHz pcm_f32le")
```

- 官方示例每帧带 `format` / `sample_rate_hz`；relay 原先发 PCM16 且不带字段，靠中间 adapter 猜采样率。
- 实测同一段 4.5 s 语音：PCM16 无头部 → `speech_started=2` / `response.created=2`（回两遍）；
  f32le + `sample_rate_hz=16000` → 1 次回复。
- 结论：relay 在 `normalizeAppendFrame()` 里统一 Int16→Float32 并标注，session 声明
  `input_audio_format: "pcm_f32le"`（输出仍 `pcm16` / 24 kHz）。

### 14.2 `session.updated` 不可作为状态源

实测只在会话开始推 2 次（`turn_state` 恒 `idle`，`active_response_id` 恒 `null`），之后不再推。
窗口状态只能靠 `response.created` / `response.done` + `input_audio_buffer.speech_started` /
`speech_stopped`，再加本地发射闸门。

### 14.3 轮次判定与可调项

```text
CHECKS = 0.2, 0.35, 0.5, 0.8, 1.3, 2.0   静音秒数，到点问一次 DuplexJev
THRS   = 0.95, 0.85, 0.7, 0.5, 0.35, 0.25  对应 P(finished) 阈值
MIN_RELEASE       = 0     判完立刻接话（这是「话中换气被打断」的来源）
MIN_RELEASE_AFTER = 1.0   仅当用户已说满这么久才应用上面的等待
```

per-session 可经 `extra_body` 调：`min_release_s`、`min_release_after_s`、`turn_fallback_s`。
本仓库取 `min_release_s=0.5`、`min_release_after_s=0.8`。

### 14.4 工具续答的归属（更正旧结论）

- 引擎层 `tool_mode="realtime"` **不会**自动续答：118 的 `duplex.py` 仍是
  `supports_core_resumable_request=False`（`patch_realtime_capabilities.py` 未应用）。
- 因此直连时必须由客户端显式发 `response.create` —— 与 OpenAI Realtime 官方语义一致
  （「Adding a function call output does not automatically trigger another model response」）。
- 官方推荐的分层架构是**网关**：客户端 `session.hello` + `client.tools` →
  `client.action.request` → `client.action.result`，续答与播报由网关的 delivery runtime 负责
  （`qwaudio-gateway` `:3101` 已实现，见 `docs/gateway-protocol.zh.md` §5.3）。
  本仓库当前保留直连 + 窗口/闸门；若要统一到官方语义，整体迁到网关而不是继续补引擎。

### 14.5 安全窗口与发射闸门

```text
canSpeak() = 未终结 && !userTurnActive && inFlightCalls === 0
             && activeResponseId === null && turnState ∈ {null, "idle"}
             && 不在 awaitingResponse 的 2 s 闸门内

工具续答   pendingFollowUp 单值（一轮多个结果合并一次）
           200 ms 重试，5 s 上限，超时丢弃并 warn
发射闸门   每次 response.create 后记 awaitingResponseSince
           response.created / response.done 清除；2 s 超时放行
播报       复用同一窗口；一次只说一件事（续答优先，公告等下一窗口）
```

## 15. 验收总表

| Phase | 验收 |
| --- | --- |
| 1 | websocat 连上并收到 session.updated；静音 PCM 触发 audio.delta；未登录被拒 |
| 2 | 伪造 function_call 能创建 Paperclip 评论/run；完成时注入播报 item |
| 3 | 浏览器：说话有回复、打断生效、任务卡状态、完成后播报 |
| 4 | 多标签互不干扰；并发/超时/回滚开关生效 |
