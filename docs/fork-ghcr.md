# Fork GHCR 镜像构建（amd64）

原项目 Docker Hub 发布工作流不变。Fork 专用工作流
[.github/workflows/fork-ghcr.yml](../.github/workflows/fork-ghcr.yml)
在 `feature/remote-device-access` 分支 push 时构建两份原有 Dockerfile，
原生 Linux amd64，不需要 QEMU、GPU、Docker Hub 登录或额外 Secret。
两张镜像构建完成后分别进行自动重连及远程 MCP 测试、前端生产构建，均成功才尝试发布。
这不是手机真机或公网连接的端到端验收。

由于上游包含一个没有对应 `.gitmodules` 项的 gitlink，工作流从公开 fork
匿名 fetch 触发时的确切 SHA，关闭子模块递归并核对 detached HEAD，
不调用会递归检查子模块的 checkout action。若以后将仓库改为私有，
此匿名 checkout 将有意失败，需要另行设计受限的读取认证。

## 首次启用

1. 在 fork 的 GitHub Actions 页面启用 GitHub Actions（fork 默认不会运行）。
2. 推送该 feature 分支。工作流使用 GitHub 自动授予的 `GITHUB_TOKEN`，
   只申请 `contents: read` 和 `packages: write`。
3. 在 Actions 中确认同一运行的前、后端镜像均推送成功。
   每张镜像最多尝试发布三次（15 秒、30 秒退避），并通过 GHCR
   读取 tag 的 manifest（若为索引则选取 linux/amd64 子 manifest），核对远端
   config 的有序 rootfs.diff_ids 与本地测试镜像的 RootFS.Layers，并比较架构、
   系统、用户、source/revision 标签和关键启动配置，公布已核验的 manifest digest。
   Docker containerd 镜像存储可能返回 manifest/index ID，因此不把本地 ID 当作 config digest。
   若仅有一个成功，不能混用不同提交的镜像。重跑失败的 job。
   若持续出现 `denied`，先检查软件包的 Package settings → Manage Actions access
   是否包含当前 fork 且具有写入或管理员权限。镜像关联仓库和 Actions 访问授权是
   不同设置；不要因临时失败直接删除软件包或改用权限更大的长期凭据。
4. workflow_dispatch 只允许 feature 分支；GitHub 要求工作流存在于默认分支
   才能进行手动触发，因此仅在 feature 分支添加文件时，应使用 push 或重新运行。
   无需为手动按钮提前合并主分支。

## 在 NAS 使用镜像

镜像名称（把 OWNER 换成 fork 所有者的小写名，COMMIT 换成本次构建
对应的完整 40 位 SHA；以 Actions 总结页实际输出为准）：

```text
ghcr.io/OWNER/cloud-phone-backend:sha-COMMIT
ghcr.io/OWNER/cloud-phone-frontend:sha-COMMIT
```

每次提交使用唯一 SHA 标签，不覆盖 `latest`。同一提交重新构建可能因基础镜像更新
而产生不同摘要，要求不可变部署时使用实际发布的 `@sha256:...`。确认两个镜像发布成功、
版本匹配后再替换本地 Compose 的两个 image 字段。

新 GHCR 软件包默认私有，即使仓库公开也不等于镜像公开。仅个人自用时可以保持私有，
在 NAS 上使用有读取权限的经典 PAT（`read:packages`）通过 `docker login ghcr.io`
登录，按提示输入 token；勿把 token 放进 Compose、文档、命令参数、日志或提交。
若确认愿意公开镜像，可在 GitHub 各软件包的 Package settings 中明确修改为 Public，
之后才支持匿名拉取。工作流不会自动改变可见性。若包名已存在而推送被拒绝，
核对 Manage Actions access 和仓库关联权限。

工作流不会自动修改 NAS。原有 Docker Compose 的端口、数据目录、设备 ADB 授权、
HOME、局域网及反代配置保持不变；更新前保存原 image 值，以便回滚；
不执行 `docker compose down -v` 或清空数据。

官方说明：[GitHub Actions 事件](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)、
[手动执行](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)、
[GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)、
[包可见性和权限](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)。
