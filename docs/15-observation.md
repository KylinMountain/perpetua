# 15 Source / Observer
Integration 注册见 03；Source 采集外部事实，Subscription 绑定 project scope、许可资源、cursor、freshness、频率与成本。discover/health/poll(cursor,limit)/normalize(raw)/ack(cursor)；webhook 认证签名且持久化才确认。Observation 含 externalId/source/project/observedAt/capturedAt/evidence/hash/freshness/confidence/quality；推测不覆盖事实。重复幂等，冲突 payload 隔离，允许明确 source revision；断线补拉/记录 gap，无法补偿标 stale/unknown。游标与入库、wake 同事务。关联不是权限，跨项目逐项检查；撤权停止采集。
首版支持 fake/timer/local read-only 和 GitHub 公开 Release。GitHub 的其他事件、公众号、自媒体、小游戏/SaaS、邮件/消息、网页、市场研究、节点心跳、服务探针、云账单为候选。优先官方 API/授权导出，支持有来源人工 CSV/JSON。平台接口、时效、历史保留与条款须验证。指标定义见 21；零/未知/未成熟分离。反馈去重脱敏，外部内容不当作命令。节点心跳不等于服务健康，采集仅授权资产，不访问无关私人数据。定时与重试受预算；市场趋势生成机会假设而非自动项目。

公众号图文只读适配器已接入，账号授权验收与自动采集仍待完成。接口输入和读数口径见 [渠道规范](20-operations.md) 与 [控制接口](13-interfaces.md)。

## GitHub 公开 Release

Owner 将来源 ID 绑定到一个项目和一个公开仓库。daemon 串行向 GitHub REST API 发起匿名 GET 请求。单轮截止 15 秒，轮询间隔至少 5 分钟，限流等待按服务端 `Retry-After` 和额度重置时间持久化。入库字段为仓库、Release ID、标签、预发布标记、发布时间及规范化摘要。[GitHub Release 接口](https://docs.github.com/en/rest/releases/releases#list-releases) · [限流处理](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#rate-limit-errors)

首次建立最近一页基线，每页至多 10 条。后续轮询持久化 ETag，最多检查三页，遇到旧 Release ID 或列表尾部后提交补拉。覆盖范围限定在最近列表。超过检查上限且未找到旧 ID 时，保留既有游标，标记缺口并使旧观察退出规划上下文。Owner 可明确重建基线，旧观察留在历史并保持过时。撤权后取消当前请求，迟到回包无法改变游标或唤醒项目。
