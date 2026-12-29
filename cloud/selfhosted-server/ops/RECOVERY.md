# 自建同步服务恢复材料与演练指南（S03）

本文档说明 `workbench-sync` 自建同步服务的完整恢复集合与边界。日常定时脚本 `ops/backup.py` **仅备份 SQLite 数据库**，不包含网关密钥与环境配置，单独依赖数据库文件无法保证原域名无损恢复。

## 1. 完整恢复材料清单

要实现“同源 HTTPS 域名 + 原账号分区”恢复，需同时具备以下 5 类材料：

| 材料 | 默认位置（相对 `$WB_SYNC_HOME`） | 是否包含在 `ops/backup.py` | 保管要求 |
|---|---|---|---|
| 1. SQLite 数据库 | `data/workbench-sync.sqlite3` | 是（7 天在线快照） | 定期校 `PRAGMA quick_check` |
| 2. 网关私钥身份 | `gateway/identity` | **否** | 仅经所有者批准离线加密托管 |
| 3. 网关主机校验依据 | `gateway/known_hosts` | **否** | 核对主机公钥指纹，防中间人 |
| 4. 服务环境配置 | `service.env` | **否** | 含 `JWT_SECRET`、`PUBLISHABLE_KEY`、`PUBLIC_URL` 等，必须加密离线保管 |
| 5. 部署版本号 / 提交 SHA | `current/` 发布元数据 | **否** | 保证恢复出的静态壳与接口版本一致 |

> **严格禁令**：严禁将 `gateway/identity`、`service.env` 或未加密私钥平放到日常 `backups/` 数据库目录、公开代码仓库或 CI 产物中。密钥与加密密文必须分开保管；交接记录只写版本号、校验结果、日期与保管人角色，不写任何口令或密钥值。

## 2. 域名与账号分区关系（重要）

客户端账号本地分区键按以下公式计算：

```text
owner = SHA-256(UTF-8("wb1\n" + normalizedOrigin + "\n" + lower(verifiedUserId)))
```

- **同源恢复**：恢复相同的 `PUBLIC_URL`（规范 HTTPS origin）与数据库时，原用户的 `owner` 不变，本机旧账本与本地计划可直接续接。
- **更换域名**：如果改用新的 HTTPS 域名，客户端将算出新的 `owner` 分区；**原有云端数据库和旧本地分区都不会被删除**，但新域名下的登录态不会自动认领旧域名的本地分区，需按离线导出/人工导入流程迁移，切勿仅凭邮箱强行合并旧库。
- **禁止从 `Host` 推导配置**：生产环境必须显式设置规范 HTTPS `PUBLIC_URL`；未设置时 `/api/public-config` 返回不可用，本机离线学习不受影响。

## 3. 停服与恢复操作检查点

1. 停服与重启统一使用 `ops/service.sh stop|restart`（或与 `ops/gateway.sh` 共用 `run/control.lock`），等待旧进程核验退出后再启新实例，禁止强行删除仍存活的 PID 文件。
2. 恢复演练应在**隔离目录与合成账号**中验证：
   - 核对恢复后 `/api/health` 与 `/api/public-config` 返回预期 `PUBLIC_URL`；
   - 使用合成账号验证登录、刷新令牌轮换、读取旧计划与资料。
3. 未经正式备份验证前，不得对外承诺服务可无损迁移。
