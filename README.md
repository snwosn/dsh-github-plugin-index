# DSH GitHub 插件索引生成器

通过 GitHub Search API 定期搜索 DeepSeek Harness（DSH）插件仓库，读取 `package.json` 与版本信息，生成 DSH 插件市场使用的 format 1 索引（`index.json`）。

- 本地一键生成：`npm run generate`
- 定时运行：GitHub Actions 每天定时生成并部署到 GitHub Pages
- 生成的索引可直接填入 DSH 插件市场的「自定义插件索引」

## 环境要求

- Node.js ≥ 20（开发时使用 Node 24）
- npm
- 可访问 GitHub API、`raw.githubusercontent.com`、npm registry

## 本地使用

```powershell
cd dsh-github-plugin-index
npm install
npm test
npm run generate -- --verbose
```

生成结果在 `public/index.json`，图标文件在 `public/icons/`。第一次运行建议先看一遍 `--verbose` 输出的警告。

建议本地设置 GitHub Token，避免未认证搜索限流（10 次/分钟）：

```powershell
$env:GITHUB_TOKEN = "ghp_xxx"   # 只需要 public_repo 权限（经典 token）或只读 public 权限
npm run generate -- --verbose
```

也可以使用命令行参数：

```
npm run generate -- --config my-config.json --out dist --token ghp_xxx --verbose
```

- `--config, -c`：配置文件路径，默认 `config.json`
- `--out, -o`：覆盖配置里的 `output`
- `--token, -t`：GitHub token（也读取 `GITHUB_TOKEN` / `GH_TOKEN`）
- `--verbose, -v`：打印全部警告
- `--help, -h`：帮助

### 遇到 TLS 证书错误

如果本机 Node 报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`、`unable to verify the first certificate`、`SELF_SIGNED_CERT_IN_CHAIN` 等错误，通常是系统或代理根证书没有被 Node 信任：

- 优先使用系统 CA 重试（Node 22.19+/24 支持）：

  ```powershell
  npm run generate:system-ca -- --verbose
  ```

  等价于 `node --use-system-ca src/cli.mjs --verbose`；在本项目开发机上实测该方式可正常访问 GitHub。
- 或者把 CA 证书路径加入环境变量 `NODE_EXTRA_CA_CERTS` 后重试。
- 仅本地临时排查可用 `NODE_TLS_REJECT_UNAUTHORIZED=0`（会关闭证书校验，**不要**在 CI 或生产使用）。

## 配置（config.json）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `title` / `description` | 中英双语 | 索引标题和描述；字符串或 `{ "en": "...", "zh": "..." }`，必须含 `en` |
| `queries` | 4 个默认查询 | GitHub 搜索语法，如 `topic:dsh-plugin`，至少一个 |
| `searchSort` | `stars` | `stars` / `updated` / `best-match` |
| `searchOrder` | `desc` | `asc` / `desc` |
| `pagesPerQuery` | `2` | 每个查询抓取页数（每页 100，GitHub 单查询最多 1000 条） |
| `maxRepos` | `120` | 搜索候选仓库上限；`0` 表示不限制（仍受 GitHub 1000 条上限约束） |
| `minStars` | `0` | 过滤低于该星标数的仓库 |
| `extraRepos` | `[]` | 必查仓库列表，`owner/name` 或 GitHub URL，不受 `maxRepos` 限制 |
| `excludeRepos` | `[]` | 排除的仓库列表 |
| `includeForks` / `includeArchived` | `false` | 是否包含 fork / 归档仓库 |
| `includeMonorepos` | `true` | 根目录不是 bundle 时扫描子目录 `package.json`（最多 3 层） |
| `maxManifestsPerRepo` | `20` | 每个仓库最多检查的 `package.json` 数量；`0` 不限制 |
| `preferNpm` | `true` | 有 npm 版本时只用 npm 版本 |
| `includeGitVersions` | `true` | 没有 npm 版本时回退到 git commit/tag 版本 |
| `maxTagsPerPackage` | `3` | 最多检查的 release tag 数；`0` 关闭 tag 检查 |
| `includeStars` | `true` | 写入 `github_stars` 排序指标 |
| `includeNpmDownloads` | `true` | 为 npm 插件写入 `npm_weekly_downloads`（来自 api.npmjs.org） |
| `inlineIconBytes` | `8192` | 图标小于等于该字节数时内联为 data URL（上限 32768） |
| `maxIconBytes` | `262144` | 单个图标大小上限 |
| `maxLabels` | `40` | 最多声明的标签数（来自仓库 topics） |
| `concurrency` | `4` | 并发处理的仓库数（1–16） |
| `timeoutMs` | `20000` | 单次 HTTP 请求超时 |
| `maxWaitMs` | `90000` | GitHub 限流时最多等待时间 |
| `maxRetries` | `3` | 网络错误/5xx/限流重试次数 |
| `maxRepoErrors` | `5` | 允许的仓库级错误数，超过则失败 |
| `registry` | `https://registry.npmjs.org/` | npm registry 地址 |
| `output` | `public` | 输出目录，只能是当前目录内的相对子目录 |

## 生成逻辑

1. 按 `queries` 调用 GitHub Search API，合并去重并按星标排序，应用 `maxRepos`、`minStars`、`extraRepos`、`excludeRepos` 等过滤。
2. 读取仓库默认分支根 `package.json`；若声明了 `dsh.bundle.patch` 即视为 DSH 插件包。否则（开启 `includeMonorepos` 时）用 git tree API 查找深度 1–3 的子目录 `package.json`。
3. 读取 npm packument（若存在）中的有效版本，否则/同时读取 git 标签（`v1.2.3`、`1.2.3`、`name@1.2.3`）与默认分支 HEAD。
4. 读取首页展示字段、图标和仓库 topics，生成插件条目、`github_stars` / `npm_weekly_downloads` 排序指标。
5. 用 `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 校验结果，通过后写入 `index.json`。
6. 整个过程只调用 HTTP API 读取 package.json 元数据，不执行任何第三方代码。

## GitHub Actions 定时运行

仓库已包含 `.github/workflows/generate.yml`：

- 默认每天 03:17 UTC 运行一次（GitHub 定时任务可能有延迟）；可在 `cron` 处修改。
- 支持在 Actions 页面手动 `Run workflow`。
- 运行 `npm ci` → `npm test` → `npm run generate`，然后把 `public/` 发布到 GitHub Pages。
- 使用 Actions 自带的 `GITHUB_TOKEN`，无需额外配置 secret。

启用步骤：

1. 把本项目推送为一个 GitHub 仓库。
2. 仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
3. 打开 **Actions** 页面，手动运行一次 `Generate plugin index` 验证。
4. 完成后索引地址为：

   ```
   https://<你的用户名>.github.io/<仓库名>/index.json
   ```

   根地址 `https://<你的用户名>.github.io/<仓库名>/` 会显示一个简单的插件浏览页。

## 在 DSH 中使用

在 DSH 的插件市场设置中打开「自定义插件索引」，把上一步的 `https://.../index.json` 地址添加为索引源，保存后刷新/重启插件市场即可看到生成的插件列表。

> 如果索引放在私有仓库或需要鉴权，GitHub Pages 无法直接提供；此时需要改用自己的静态文件服务器或带鉴权的托管方式。默认方案面向公开仓库。

## 目录结构

```
config.json                  默认配置
src/cli.mjs                  命令行入口
src/generate.mjs             搜索、发现、版本与索引生成主流程
src/github.mjs               GitHub API / raw 文件客户端
src/manifest.mjs             package.json 规则与 DSH 版本范围解析
src/config.mjs               配置校验
src/util.mjs                 小工具
test/                        node:test 测试（含离线 mock 端到端测试）
site/index.html              GitHub Pages 插件浏览页
.github/workflows/generate.yml
```

## 已知限制

- GitHub Search 单个查询最多只能拿到前 1000 条结果，仓库规模再大时需要增加查询条件（topic、关键词等）。
- 每个仓库只读取前 100 个 tag（GitHub `/tags` API 一页），检查数量受 `maxTagsPerPackage` 限制。
- 只收录声明了 `dsh.bundle.patch` 的包；未发布 npm 且没有有效 commit/tag 的插件会被跳过。
- 图标仅支持 svg/png/jpg/jpeg/webp，且需要文件路径是相对包目录的安全路径。
- 定时任务依赖 GitHub Actions 调度，首次启用手动运行一次，并确认 Pages 来源已设为 GitHub Actions。
