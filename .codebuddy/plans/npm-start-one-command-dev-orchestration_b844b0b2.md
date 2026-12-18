---
name: npm-start-one-command-dev-orchestration
overview: 新增 `npm run start` 一键开发编排：探测并自动避让端口（统一写入 `.env.dev`）、按需安装依赖、用 `docker-compose.dev.yml` 起 PostgreSQL/Redis、非交互初始化数据库（自动生成并持久化 admin 密码）、并行启动 web/api 并打印访问地址与凭据。
todos:
  - id: setup-env-entry
    content: 新增 .env.dev.example、配置 .gitignore 白名单，根 package.json 添加 start 脚本
    status: completed
  - id: make-ports-configurable
    content: 改造 vite.config.ts 支持 DEV_WEB_PORT，保留 E2E 优先级与 strictPort
    status: completed
  - id: implement-dev-start
    content: 实现 scripts/dev-start.mjs 完整编排：env、端口、依赖、compose、初始化、启动与打印
    status: completed
    dependencies:
      - setup-env-entry
      - make-ports-configurable
  - id: update-docs
    content: 更新 scripts/AGENTS.md 索引与中英 README 快速开始说明
    status: completed
    dependencies:
      - implement-dev-start
---

## 用户需求

用户希望在某中后台 monorepo 里新增一条命令：`npm run start`，一条命令完成本地开发环境的全部启动准备，最终在终端打印访问地址与登录凭据。

## 产品概述

一个面向开发者的「一键启动」体验：执行单条命令后，自动准备好环境变量、端口、依赖、数据库容器与初始账号，并把前后端服务拉起，开发者无需再按文档逐步手工执行五条命令。

## 核心功能

- 单命令编排：一次调用完成基础设施启动、依赖检查安装、数据库初始化、前后端应用启动。
- 端口自动避让：默认端口被占用时自动顺延到可用端口，并把最终端口写回环境变量文件；端口统一在环境变量文件中配置。
- 幂等依赖检查：仅在缺失时安装 Node 依赖与 Python 依赖，已安装则跳过。
- 基础设施编排：通过 docker compose 用 docker-compose.dev.yml 启动 PostgreSQL 与 Redis。
- 数据库幂等初始化：仅在未初始化时建表灌数据，避免重复初始化清空数据；管理员密码首次随机生成并持久化，之后复用。
- 动态端口传播：前端 API 地址、后端跨域白名单随实际端口自动调整，避免端口改变后接口全部跨域失败。
- 访问信息输出：服务就绪后打印 Web 地址、API 地址、文档地址、管理员账号与密码，并提示端口是否发生调整。
- 优雅退出：收到中断信号时停止前后端子进程，基础设施容器保留。

## 技术栈选型

- 编排入口：Node.js ESM 脚本 `scripts/dev-start.mjs`，沿用仓库现有 `scripts/*.mjs` 约定，零新增第三方依赖，仅用 `node:net`、`node:child_process`、`node:fs`、`node:path`、`node:crypto`。
- 包管理：pnpm（仓库 `packageManager: pnpm@11.21.0`）；Python 侧用 uv（`apps/api/pyproject.toml`）。用户执行 `npm run start`，脚本内部统一走 pnpm/uv/docker。
- 基础设施：`docker compose -f docker-compose.dev.yml --env-file .env.dev up -d`，只起默认 profile 的 PostgreSQL 与 Redis，不启动可选 profile（mssql/rabbitmq/rustfs）。
- 应用进程：apps/web 用 Vite，apps/api 用 uvicorn，由编排脚本作为子进程并行拉起；不使用 `turbo dev`（它会连带 worker/desktop，超出范围）。

## 实现策略

采用「单一编排脚本 + 分阶段流水线」：脚本顺序执行前置检查、环境准备、端口分配、依赖安装、基础设施启动、应用环境生成、数据库初始化、服务启动，任一阶段失败即打印可操作提示并退出。

关键决策与权衡：

- 端口真相源唯一：根目录 `.env.dev`（gitignore）保存最终端口与管理员密码，由 `.env.dev.example` 模板生成；探测到占用就把新端口写回文件，实现跨次运行幂等，避免每次启动端口漂移。
- 端口探测用 `node:net` 对 127.0.0.1 逐一监听探测（EADDRINUSE 判定占用），默认从配置值起顺序尝试，四个端口互相去重；复杂度 O(端口数 × 步长)，实际常量级。瓶颈只在首次 `pnpm install` / `uv sync` / 镜像拉取，后续为秒级文件 stat 检查。
- 已在运行的 compose 容器要复用其已映射端口：先用 `docker compose ps` / `docker inspect` 读取运行中容器的宿主端口，若匹配则视为「自己人」，不再另起一套数据库。
- 不改 `apps/api/package.json` 的 `dev` 脚本（保留手工开发用），编排脚本直接以显式 `--port` 启动 uvicorn，避免依赖 pnpm 转发参数覆盖重复 `--port` 的未定义行为。
- 不改 OAuth2 `plugin.toml` 回跳与 `apps/desktop/scripts/dev.mjs` 默认值（用户已确认本次不改）。本地 OAuth2 是占位配置，不影响常规开发；在文档中注明该限制。

## 执行细节

- `.gitignore` 现有 `.env*` 全忽略，必须新增 `!.env.dev.example` 白名单；`.env.dev` 保持被忽略。
- 模板 `.env.dev.example` 至少含：`DEV_BIND_HOST=127.0.0.1`、`POSTGRES_PORT=5432`、`REDIS_PORT=6380`、`WEB_PORT=8888`、`API_PORT=8088`、`INIT_ADMIN_PASSWORD=`（留空表示首次生成）。
- 依赖检查：`node_modules` 缺失或 `pnpm-lock.yaml` 更新时执行 `pnpm install --frozen-lockfile`；`apps/api/.venv/bin/python` 缺失时执行 `pnpm --filter api exec uv sync --group dev`。不自动安装 prek hooks 与 Playwright 浏览器（超出需求，且耗时）。启动前校验 node ≥ 22.13、pnpm、uv、docker compose 可用。
- 应用环境：若 `apps/api/backend/.env` 不存在，从 `.env.example` 复制后回填 `DATABASE_PORT`、`REDIS_PORT`、`DATABASE_HOST`、`REDIS_HOST`，并把 `TOKEN_SECRET_KEY` 的 `CHANGE_ME` 占位替换为 `crypto.randomBytes` 生成的随机值；若已存在只按需更新脚本负责的键，不覆盖用户已有配置。
- 动态端口传播：给 API 子进程注入 `CORS_ALLOWED_ORIGINS`（JSON 数组，含 `http://127.0.0.1:<webPort>`、`http://localhost:<webPort>`、`app://local`）；给 Web 子进程注入 `DEV_WEB_PORT=<webPort>` 与 `VITE_API_BASE=http://127.0.0.1:<apiPort>`。后者同时驱动 Vite 的 `/uploads` 代理与前端 `API_BASE`，无需另改代理配置。
- 数据库初始化幂等：先执行 `pnpm db:current`（alembic current），成功且有版本号视为已初始化；否则用 `FBA_INIT_ADMIN_PASSWORD` 环境变量非交互执行 `pnpm db:init`，并向其 stdin 缓冲写入 `y\n` 通过 `Prompt.ask` 确认。绝不无条件重复 init（`cli.py` 的 `initialize_database(drop_existing=True)` 会 drop_all）。注意 `--auto` 模式会走 `setup_env_file()` 二次交互并覆盖 `.env`，不可使用。
- 服务启动与就绪：并行 spawn 两个子进程（stdio inherit）；轮询 `http://127.0.0.1:<apiPort>/health/ready` 与 Web 端口 TCP 可连，带超时；就绪后打印 Web URL、API 地址、`/docs` 文档地址、账号 `admin`、密码（来自 `.env.dev`），以及「端口已从默认值调整」的提示。
- 生命周期：注册 SIGINT/SIGTERM，Unix 下用 detached 进程组批量 kill 子进程，保留 compose 基础设施；不触碰无关脚本与 CI。
- 日志：沿用仓库脚本的朴素 `console.log` / `console.error` 风格，按阶段加前缀；凭据只打印一次，不写入日志、不在错误信息里回显完整环境变量。

## 架构设计

```mermaid
flowchart TD
    A[npm run start] --> B[dev-start.mjs]
    B --> C[前置检查 node/pnpm/uv/docker]
    C --> D[加载或生成 .env.dev 与 admin 密码]
    D --> E[端口探测与回写 env]
    E --> F[按需安装 JS / Python 依赖]
    F --> G[docker compose 起 PostgreSQL + Redis]
    G --> H[生成或更新 apps/api/backend/.env]
    H --> I{数据库已初始化?}
    I -- 否 --> J[非交互 fba init 并写入 admin 密码]
    I -- 是 --> K[跳过初始化]
    J --> L[并行启动 web 与 api 子进程]
    K --> L
    L --> M[健康检查就绪]
    M --> N[打印 URL 与凭据]
```

## 目录结构

根目录：

- `package.json` [MODIFY] 新增 `"start": "node scripts/dev-start.mjs"`，放在 `dev` 之前，保持脚本命名风格一致。
- `.gitignore` [MODIFY] 在 env 文件白名单区新增 `!.env.dev.example`，让模板可提交而 `.env.dev` 仍被忽略。
- `.env.dev.example` [NEW] 端口与凭据模板，字段见执行细节；带中文注释说明「占用时自动顺延并回写」「密码首次生成」。
- `.env.dev` [NEW，运行时生成，gitignore] 由模板复制而来，保存最终端口与 `INIT_ADMIN_PASSWORD`，脚本每次启动更新端口。
- `scripts/dev-start.mjs` [NEW] 核心编排脚本：加载/生成 env、端口探测与回写、依赖检查安装、compose 启动、backend .env 生成、幂等 DB 初始化、并行启动 web/api、健康检查、打印信息、信号处理。沿用 `arch-check.mjs` 的 shebang + 注释序言风格。
- `scripts/AGENTS.md` [MODIFY] 在顶部脚本索引新增 `dev-start.mjs` 与 `pnpm start` 条目（满足 ctx:check 的 dead-script/dead-path 约束）。
- `README.zh-CN.md` [MODIFY] 在「快速开始」补充 `npm run start` 一键路径，说明它替代原有五条手工命令，并注明端口自动避让、密码从终端输出读取、OAuth2 回跳仍固定 8888 的限制。
- `README.md` [MODIFY] 同步在 Quick Start 补一句 `npm run start` 一键路径，保持中英文档一致。

apps/web：

- `apps/web/vite.config.ts` [MODIFY] 将 `server.port` 从 `Number(process.env.E2E_WEB_PORT) || 8888` 扩展为 `Number(process.env.E2E_WEB_PORT) || Number(process.env.DEV_WEB_PORT) || 8888`，保留 `E2E_WEB_PORT` 优先级与 `strictPort: true`；`/uploads` 代理保持读取 `process.env.VITE_API_BASE` 回退 8088。

apps/api：

- 无文件修改；编排脚本直接以 `pnpm --filter api exec uv run python -m uvicorn backend.main:app --port <动态端口> --reload --reload-dir backend` 启动，保留现有 `dev` 脚本供手工使用。

## 关键代码结构

端口分配与环境变量回写是脚本内唯一需要精确契约的内部接口，示意如下（仅签名/结构）：

```ts
// scripts/dev-start.mjs 内部约定
// 返回避让后的最终端口，若发生变更由调用方写回 .env.dev
// async function allocatePort(preferred: number, reserved: Set<number>, host: string): Promise<number>
// async function upsertEnvFile(path: string, updates: Record<string, string>): Promise<void>
```

```ts
// 注入子进程的最小环境契约
// web: { DEV_WEB_PORT: string; VITE_API_BASE: string }
// api: { CORS_ALLOWED_ORIGINS: string }  // JSON 数组字符串，Settings 从 env 读取且优先于 .env
```