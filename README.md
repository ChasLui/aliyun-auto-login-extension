# aliyun-auto-login-extension

阿里云子账户自动登录的插件

## 说明

平时很依赖阿里云 Web 系统的朋友会发现，~阿里云的账号 session 太短，几乎过几个小时就得重新登录~ （现在可能也得每天登录）。使用该插件可以通过非官方渠道解决该问题。

### 功能特性

- 在主账户登录界面（含新版 `havanaone` 登录页）上，增加「子账号登录」入口（`target="_top"`，支持中键与键盘访问）
- 访问子账户登录页面时，自动兼容 2026 两步 React RAM SPA 与旧版表单，并使用保存的凭据自动登录
- 登出判断（`passport.aliyun.com/logout.htm`），避免重复自动登录
- 弹窗支持回车保存、清空凭据、错误提示与浅色/深色主题自适应
- 最小权限 MV3 Manifest（仅 `storage` 权限，生产构建零常驻 Service Worker）

## 安全与隐私说明

- **仅本地存储**：凭据保存于 `chrome.storage.local`（不经 `storage.sync` 同步至云端）。若此前版本曾存于 `storage.sync`，首次读取时会自动迁移至 `local` 并删除云端副本。
- **明文风险提示**：Chrome 扩展本地存储不提供硬件级加密；建议仅在个人受信任设备上使用，并为阿里云 RAM 账号开启 MFA 多因素认证。
- **租户匹配与防循环保护**：在企业专属登录页（如 `signin.aliyun.com/<tenant>/login.htm`）上，仅当保存的完整用户名域名与当前租户一致时才自动填写提交；同时结合登出来源判断与 15 秒 `sessionStorage` 冷却时间防止无限自动提交。
- **零外发数据**：扩展不含任何统计埋点、遥测或第三方网络请求；`bun run watch` 本地热重载 WebSocket 仅监听 `127.0.0.1` 且校验扩展 `Origin`。

## 如何运行项目

1. 使用 `git clone` 下载本项目的代码，并进入到项目根目录
1. 使用 `bun install` 安装依赖
1. 使用 `bun run build` 输出 `build/chrome` 文件夹
1. 在 Chrome 中打开 `chrome://extensions/` 页面
1. 选中开发者模式，点击「加载已解压的扩展程序」，选择项目中的 `build/chrome` 文件夹

## 开发

```bash
bun run watch
```

## 校验与测试

需要 Bun `>= 1.5.0`（全部构建、打包、格式化、Lint、类型检查与校验均使用 Bun 内置能力，无 Biome / tsc / fflate 第三方依赖）。

```bash
bun run check
bun run format
bun run test:e2e
bun run verify:live-dom
bun run reload:ego
```

- `bun run check`：依次执行 `lint`、`typecheck`、`test`、`build`、`dist` 与 `verify:extension`（含 manifest 一致性、match pattern、DOM 选择器契约检查）。
- `bun run test:e2e`：自动查找 `CHROME_BIN`、`ego lite`、`Google Chrome` 或 `Chromium` 并在隔离临时配置中运行端到端验证。
- `bun run verify:live-dom`：只读检测真实阿里云主/子账号登录页的重定向 URL 与关键 DOM 选择器是否发生漂移（不提交任何凭据）。
- `bun run reload:ego`：重新构建生产包并在当前运行的 `ego-lite`（默认 `Default` Profile，可传 `--profile=<name>`）中按路径精确重载并校验零错误。

## 打包

```bash
bun run build

bun run dist
```

执行 `bun run dist` 后会生成 `dist/chrome.zip`。

### Chrome 浏览器打包

1. 访问 `chrome://extensions/`
2. 点击打包扩展程序
3. 扩展根目录选择 `$dir/build/chrome`
4. 私钥文件选择 `$dir/build/aliyun-auto-login.pem` (git 不提交，维护者自己管理)
