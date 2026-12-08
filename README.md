# 星河 NEWWORK 官网

- [官网](https://www.tps.homes/) · [服务状态](https://www.tps.homes/status/)
- Minecraft Java 版进服地址：`mc.tps.homes`（生存服、创造服共用，不用另填端口）。

本仓库同步官网的静态前端源码。根目录为首页，`status/`、`services/`、`viewer/`、`user/`、`admin/` 为各自的页面入口，样式与图片在 `assets/`，浏览器模块在 `js/`。前端无需构建，可在仓库根目录运行 `python -m http.server 8080` 后打开 `http://localhost:8080/` 查看页面。

实时状态、登录和管理功能需要部署配套的 `/api/v1` 服务；仅运行静态前端不会提供这些功能。生产站由独立服务器托管，提交本仓库不会修改线上站点、DNS 或 SafeLine。服务端代码、部署配置、凭据和运行数据不随本仓库发布。

投影预览不随仓库分发 Minecraft 原版贴图包。部署者可将有权使用的贴图放在 `assets/vendor/mc/`；当贴图不可用时，预览会使用纯色渲染。

第三方代码许可见 [`licenses/`](licenses/)。
