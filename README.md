# x-research-mcp

面向公开 X 数据研究、针对大语言模型上下文优化的只读 MCP 服务。它提供帖子、回复、媒体、用户时间线与公开关系图谱的检索能力；通过一个小型鉴权网关访问 FxTwitter API，使上游网关密钥不会暴露给 MCP 客户端。

本项目仅用于公开数据研究：不支持发帖、点赞、关注、私信或访问私密账号。X/FxTwitter 的可见性、排序、折叠、删除和限流都会使结果不完整；工具会在可行时返回扫描深度与完成状态。

## 特性

- 返回短预览、截断标记和字符数，避免长文本撑爆 LLM 上下文。
- 按需读取完整帖子/回复，或直接输出 MCP 图片内容，而不是默认返回大段正文和媒体链接。
- 本地提供 `all_terms`、`phrase`、`any_terms` 三种关键词匹配方式，降低中文搜索噪声。
- 支持回复导航、关系列表搜索、互关判断、共同关注比较与互关账号扫描。
- 明确表达不确定性：未完成扫描绝不会被伪装成全量结果。

## MCP 工具

| 分类 | 工具 |
| --- | --- |
| 帖子与媒体 | `search_x_posts`、`read_x_post`、`read_x_images`、`list_x_user_posts`、`summarize_x_user_post_activity` |
| 回复 | `list_x_replies`、`read_x_reply_by_id`、`read_x_reply`、`read_x_reply_thread` |
| 用户 | `search_x_users`、`read_x_user`、`list_x_followers`、`list_x_following` |
| 关系研究 | `search_x_relationships`、`check_x_mutual_follow`、`compare_x_common_following`、`list_x_mutual_connections` |

当 `list_x_user_posts` 设置 `include_replies=true` 时，服务会向 FxTwitter 传递 `with_replies=true`，以改善回复帖覆盖率；这仍无法绕过上游可见性限制。

## 使用 Docker Compose 部署

1. 复制两个环境变量模板，并把全部占位符替换成长随机密钥。

   ```sh
   cp apps/fxtwitter-gateway/.env.example apps/fxtwitter-gateway/.env
   cp apps/x-post-mcp/.env.example apps/x-post-mcp/.env
   ```

2. 在网关 `.env` 设置 `API_KEY`；在 MCP `.env` 中将 `FX_GATEWAY_API_KEY` 设为完全相同的值。另行设置不同的 `MCP_API_KEY`，供 MCP 客户端使用。

3. 将 `MCP_ALLOWED_HOSTS` 和 `MCP_ALLOWED_ORIGINS` 中的 `mcp.example.com` 改为自己的 HTTPS MCP 域名。仅本地使用时，删除该示例域名即可。

4. 启动服务：

   ```sh
   docker compose up -d --build
   ```

默认端口只绑定到本机回环地址。若要供远程 MCP 客户端使用，请在 MCP 服务前配置 HTTPS 反向代理。

## MCP 客户端配置

选择 Streamable HTTP 传输，并使用 `/mcp` 路径与 MCP 密钥：

```json
{
  "url": "https://mcp.example.com/mcp",
  "headers": {
    "Authorization": "Bearer <MCP_API_KEY>"
  }
}
```

## 本地开发

两个应用是独立的 TypeScript 包：

```sh
cd apps/fxtwitter-gateway && npm ci && npm run build
cd ../x-post-mcp && npm ci && npm run build
```

## 安全与运行注意事项

- 不要提交 `.env`、证书、反向代理凭据或运行时数据。
- 网关 API 密钥只应保留在服务端；两个服务应部署在私有网络或回环地址。
- 网关有意只暴露 FxTwitter 的小范围只读 API 白名单。
- 缓存或当前可见的数据不能证明帖子由作者删除，也不能证明账号被封禁。

## 上游与许可证

本项目与 X Corp.、Twitter、FxEmbed 没有隶属或合作关系。它以 FxTwitter/FxEmbed 作为上游数据源，其可用性和响应格式可能变化。FxEmbed 采用 MIT 许可证发布。

本项目采用 [MIT License](LICENSE) 发布。
