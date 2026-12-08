# plugin-sync

在多台电脑之间同步已安装的 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）插件。通过 GitHub 仓库作为中转，用 OAuth（Device Flow）登录，**不依赖本地 git**。

## 功能

- **登录 GitHub**：OAuth Device Flow，自动弹出浏览器授权，无需手动填写 Personal Access Token
- **上传（Push）**：把本机已安装的插件清单（`manifest.json`）写到 GitHub 仓库。**默认只包含第三方插件**（官方 bundle 和 `@local/*`、`@deepseek-ai/dsh-*` 一律排除），面板可切换为「全部 bundle」
- **拉取（Pull）**：按仓库里的清单安装插件（只安装，**不会卸载**任何已有插件）
- **状态（Status）**：查看本机插件列表、登录状态、当前仓库，以及按当前同步范围「将上传」的插件清单

## 安装

在目标电脑的 DeepSeek Harness 中，让 Agent 执行（或手动用插件管理器）：

```
plugin_manager install_bundle "git+https://github.com/shihangya/plugin-sync.git"
```

> 目标电脑需已安装 git。

## 配置

插件有四个配置项，可在 DSH 插件详情页的「配置」面板中修改：

| 配置项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `repo` | string | `""`（空） | 同步用的 GitHub 仓库，格式 `owner/repo`，例如 `someone/my-plugin-sync`。**留空时必须在上传/拉取时传入仓库地址**；在面板输入框里点「保存」即可持久化到插件配置，之后直接用「上传/拉取」。 |
| `branch` | string | `"main"` | 同步目标分支。 |
| `scope` | `"third-party"` \| `"all"` | `"third-party"` | 上传范围：默认只同步第三方插件；`"all"` 同步全部已安装 bundle（含官方 bundle）。 |
| `clientId` | string | `Ov23liVKXv4qbiPX4tIz` | GitHub OAuth App 的 Client ID（Device Flow 用）。默认值是作者预置的 OAuth App；如想用自己的 OAuth App，改成你自己的 Client ID。 |

> 仓库地址支持 `owner/repo`、完整 URL `https://github.com/owner/repo` 与 `git@github.com:owner/repo.git` 三种写法，保存时会自动归一化为 `owner/repo`。建议代码仓库与同步数据分开：插件源码发到一个仓库，`manifest.json` 写到另一个独立仓库，避免自动生成的数据文件混进源码仓库。

### 用自己的 GitHub OAuth App

默认 `clientId` 是作者共享的 OAuth App。为安全与独立起见，你也可以创建自己的 OAuth App 并替换 `clientId`：

1. 到 GitHub **Settings → Developer settings → OAuth Apps → New OAuth App** 新建应用。
2. 记下生成的 **Client ID**，填到插件的 `clientId` 配置里。
3. Device Flow 无需 Client Secret，也不需要配置回调地址，因此插件只要求 Client ID。

> 创建 OAuth App 时，「Authorization callback URL」可填任意值（例如 `https://localhost`），Device Flow 不会用到它。

## 使用

1. 安装后，插件出现在**左侧功能栏**（图标为环形箭头）。
2. 点击图标打开面板，点「登录 GitHub」，浏览器会自动打开授权页，输入面板上显示的用户码。
3. 登录成功后，在输入框填入仓库地址，格式 `owner/repo`（例如 `shihangya/plugin-sync`），也支持完整 URL `https://github.com/owner/repo`；点「保存」把仓库持久化到插件配置（未设置仓库时「上传/拉取」按钮会置灰提示）。
4. 选择同步范围（默认「仅第三方插件」），点「上传」把本机插件清单写入仓库；在另一台电脑点「拉取」按清单安装插件。

## 如何工作

- 同步数据就是一个 `manifest.json`，包含所选同步范围内 bundle 的名称和版本。默认范围是**第三方插件**：官方 bundle（由安装包自带或按需目录提供）以及 `@local/*`、`@deepseek-ai/dsh-*` 命名的包都会被排除。
- 第三方插件通常是从 registry 或 Git 安装的，`manifest.json` 会带上它们的安装来源（`source` 字段），拉取时直接按来源安装，保证在另一台电脑装的是同一个包。
- Host 端通过 GitHub REST API 直接读写仓库，无需 git 二进制；HTTPS 请求走系统代理并信任 Windows 系统 CA 证书。
- 拉取是后台任务，前端轮询进度，每个插件安装有 10 分钟超时保护。

## 隐私

- 登录用的 OAuth access token 保存在本机 DSH 凭据里，**不会**写入仓库或上传到任何地方。
- 本仓库只包含插件源码；同步数据 `manifest.json` 写入你在插件配置里指定的仓库（运行时生成，建议与源码仓库分开）。
- 若需从仓库删除同步数据文件，可使用 `lib/github.js` 的 `deleteFile()`（Git Data API 实现，兼容仅放行 GET/POST/PATCH 的代理环境）。

## 目录结构

```
plugin-sync/
├── index.js            # Host 端：服务、HTTP 路由、Agent 工具
├── client.js           # 客户端：左侧栏面板 UI
├── cordis.patch.yml    # DSH bundle patch
├── package.json
├── icon.svg
├── lib/
│   ├── github.js       # GitHub REST API 客户端（原生 https + 系统代理 + 系统 CA；含 deleteFile 的 Git Data API 实现）
│   ├── manifest.js     # manifest 构建
│   └── system-ca.pem   # Windows 系统根证书
├── locale/
│   ├── en.json
│   └── zh.json
└── docs/
    ├── DETAIL.md
    └── preview.svg
```

## License

MIT
