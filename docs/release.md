# Pi Web Ex 发布

产品发布在 [williamxhero/pi-web-ex Releases](https://github.com/williamxhero/pi-web-ex/releases)。网页只检查，手动执行 `pi-web update` 更新全局 Ex 安装。不要用上游 npm 包覆盖 Ex。

## 产物和版本

以下标签以当前源码版本为例，不代表对应产物已发布。

- GitHub Release：标签是 `v{上游版本}+{fork 版本}`，如 `v0.21.0+1.1.0`。
- npm tarball：同一个 Release 下的 `pi-web-ex.tgz`，包名 `@williamxhero/pi-web-ex`，安装后的 CLI 仍叫 `pi-web`。不发布到 npm registry。
- OCI：`ghcr.io/williamxhero/pi-web-ex:0.21.0-ex.1.1.0`。Docker tag 不允许加号，所以镜像 tag 与界面版本字符串不同。

## Ex 版本递增规则

每次交付 Ex 仓库的修改，都要在同一批变更中递增 `fork-version.json`，不等到发版才改。兼容的新功能升次版本（minor），兼容的修复或其他非破坏性改动升补丁版本（patch），不兼容变更升主版本（major）。同一批变更按最高影响级别递增一次。根 `package.json` 的 `version` 跟随上游；同步上游版本不能代替 Ex 版本递增。

## 发布前检查

1. 核对 `fork-version.json` 已随本批变更递增。使用 `node -p "require('./bin/ex-product').APP_VERSION"` 核对完整版本，不用 `npm version patch`。
2. 确认待发布的提交已在 Ex `main` 且 CI 通过。用 `git ls-remote --tags https://github.com/williamxhero/pi-web-ex.git` 排除重复 tag。生产构建与 `npm run release:pack` 在隔离目录做，不能覆盖运行中的构建。
3. 得到发布授权后，只推送核对过的精确 tag 到 Ex remote。GitHub Actions 检查 tag 后构建包和镜像，二者成功才创建草稿、上传并公开 Release，不要把失败的草稿标成最新版。失败重试前检查是否已有草稿，不覆盖已发布资产。
4. 发布后回读 Release tag、tarball 和镜像；隔离安装该 tarball，核对 `pi-web --version` 以及页面/更新端点响应。不要只检查 npm 包名或 tag 字面。

## 上游 Web Card 示例包（独立于 Ex 发布）

`@agegr/pi-ask-user`（`examples/pi-ask-user`）和 `@agegr/pi-tic-tac-toe`（`examples/pi-tic-tac-toe`）是上游独立发布到 npm 的示例，不是 Pi Web Ex 的产物，也不随产品版本发布。Ex 用户可以安装已发布的示例，不必替换 Ex：

```bash
PI_CODING_AGENT_DIR=$(mktemp -d) pi install npm:@agegr/pi-ask-user
# 或在另一个临时 agent 目录安装 npm:@agegr/pi-tic-tac-toe
```

仅供上游授权的示例包维护者：只在示例目录自上次发布后有变化时，从对应目录手动发布（npm 2FA），不在仓库根目录操作。以下以 Ask User 为例；另一个示例须同时替换目录和包名。

```bash
cd examples/pi-ask-user
npm view @agegr/pi-ask-user version --registry https://registry.npmjs.org/  # 首次发布前为 E404
npm version patch --no-git-tag-version  # 首次发布用 0.1.0，跳过此步
npm pack --dry-run  # 检查扩展、TUI、首次运行提示、Web Card 和 README
npm publish
```

在上游 `main` 将示例版本变更与发布的修改一并提交，并用临时 agent 目录验证安装。不要在 Ex 发布中运行这些 npm 发布步骤，也不要占用上游包名发布 fork 的改动。
