# plugin-sync

在多台电脑之间同步已安装的 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）插件。通过 GitHub 仓库作为中转，用 OAuth（Device Flow）登录，**不依赖本地 git**。

## 功能

- **登录 GitHub**：OAuth Device Flow，自动弹出浏览器授权，无需手动填写 Personal Access Token
- **上传（Push）**：把本机已安装的插件清单（`manifest.json`）写到 GitHub 仓库
- **拉取（Pull）**：按仓库里的清单安装插件（只安装，**不会卸载**任何已有插件）
- **状态（Status）**：查看本机插件列表、登录状态、当前仓库

## 安装

在目标电脑的 DeepSeek Harness 中，让 Agent 执行（或手动用插件管理器）：

```
plugin_manager install_bundle "git+https://github.com/shihangya/plugin-sync.git"
```

> 目标电脑需已安装 git。

## 使用

1. 安装后，插件出现在**左侧功能栏**（图标为环形箭头）。
2. 点击图标打开面板，点「登录 GitHub」，浏览器会自动打开授权页，输入面板上显示的用户码。
3. 登录成功后，在输入框填入仓库地址，格式 `owner/repo`（例如 `shihangya/plugin-sync`），也支持完整 URL `https://github.com/owner/repo`。
4. 点「上传」把本机插件清单写入仓库；在另一台电脑点「拉取」按清单安装插件。

## 如何工作

- 同步数据就是一个 `manifest.json`，包含已安装 bundle 的名称和版本。
- Host 端通过 GitHub REST API 直接读写仓库，无需 git 二进制；HTTPS 请求走系统代理并信任 Windows 系统 CA 证书。
- 拉取是后台任务，前端轮询进度，每个插件安装有 10 分钟超时保护。

## 隐私

- 登录用的 OAuth access token 保存在本机 DSH 凭据里，**不会**写入仓库或上传到任何地方。
- 本仓库只包含插件源码和（运行时生成的）`manifest.json`。

## 目录结构

```
plugin-sync/
├── index.js            # Host 端：服务、HTTP 路由、Agent 工具
├── client.js           # 客户端：左侧栏面板 UI
├── cordis.patch.yml    # DSH bundle patch
├── package.json
├── icon.svg
├── lib/
│   ├── github.js       # GitHub REST API 客户端（原生 https + 系统代理 + 系统 CA）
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
