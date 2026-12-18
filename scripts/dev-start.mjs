#!/usr/bin/env node
/**
 * dev-start.mjs —— `npm run start` 的一键开发编排。
 *
 * 顺序：前置检查 → 准备 .env.dev / admin 密码 → 端口探测与回写 → 按需安装依赖 →
 * docker compose 起 PostgreSQL / Redis → 生成 apps/api/backend/.env →
 * 幂等初始化数据库 → 并行起 web / api → 健康检查 → 打印 URL 与凭据。
 *
 * 端口的唯一真相源是根目录 .env.dev（gitignore）：探测到占用就顺延并把最终值
 * 写回文件，下次启动直接复用。运行中 compose 容器的宿主端口优先于文件里的值 ——
 * 数据库卷里的数据跟着容器走，不能因为手工改了端口就另起一套空库。
 *
 * 不启动 celery worker / beat（那是 `pnpm dev` 的范围），也不改 OAuth2 回跳与
 * 桌面端 dev 脚本里写死的 8888（本地 OAuth2 是占位配置）。
 */
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ENV_DEV = path.join(ROOT, ".env.dev")
const ENV_TEMPLATE = path.join(ROOT, ".env.dev.example")
const API_ENV = path.join(ROOT, "apps/api/backend/.env")
const API_ENV_TEMPLATE = path.join(ROOT, "apps/api/backend/.env.example")
const COMPOSE_FILE = "docker-compose.dev.yml"
const PNPM = process.platform === "win32" ? "pnpm.cmd" : "pnpm"
const UV = process.platform === "win32" ? "uv.exe" : "uv"
const HOST = "127.0.0.1"

const log = (message) => console.log(`[start] ${message}`)
const fail = (message) => {
  throw new Error(message)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseEnv(text) {
  const result = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const equals = line.indexOf("=")
    if (equals < 0) continue
    const key = line.slice(0, equals).trim().replace(/^export\s+/, "")
    let value = line.slice(equals + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    result[key] = value
  }
  return result
}

function upsertEnv(text, key, value) {
  const pattern = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=.*$`, "m")
  const assignment = `${key}=${value}`
  if (pattern.test(text)) return text.replace(pattern, assignment)
  return `${text.replace(/\s*$/, "")}\n${assignment}\n`
}

function readText(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}

function writeText(file, text) {
  writeFileSync(file, text, "utf8")
}

function run(command, args, options = {}) {
  const { cwd = ROOT, env, allowFail = false, stdio = "pipe", timeout, input } = options
  const result = spawnSync(command, args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: "utf8",
    stdio,
    timeout,
    input,
  })
  if (result.error) {
    if (allowFail) return { ok: false, code: null, stdout: "", stderr: String(result.error.message) }
    throw result.error
  }
  const code = result.status ?? 1
  const stdout = result.stdout ?? ""
  const stderr = result.stderr ?? ""
  if (code !== 0 && !allowFail) {
    const detail = [stderr, stdout].map((s) => s.trim()).filter(Boolean).join("\n")
    fail(`${command} ${args.join(" ")} 失败（退出码 ${code}）${detail ? `：\n${detail}` : ""}`)
  }
  return { ok: code === 0, code, stdout, stderr }
}

function commandAvailable(command, args = ["--version"]) {
  const result = spawnSync(command, args, { stdio: "pipe", timeout: 15000 })
  return !result.error && result.status === 0
}

function checkPreflight() {
  const [major, minor] = process.versions.node.split(".").map(Number)
  if (major < 22 || (major === 22 && minor < 13)) {
    fail(`需要 Node >= 22.13，当前是 ${process.versions.node}`)
  }
  if (!commandAvailable(PNPM)) fail(`找不到 pnpm，请先执行 corepack enable`)
  if (!commandAvailable(UV)) fail(`找不到 uv，请先安装：https://docs.astral.sh/uv/`)
  if (!commandAvailable("docker", ["compose", "version"])) fail(`找不到 docker compose，请先启动 Docker`)
  log("前置检查通过（node / pnpm / uv / docker compose）")
}

function prepareDevEnv() {
  if (!existsSync(ENV_DEV)) {
    if (!existsSync(ENV_TEMPLATE)) fail(`缺少模板 ${path.relative(ROOT, ENV_TEMPLATE)}`)
    writeText(ENV_DEV, readText(ENV_TEMPLATE))
    log(`已生成 ${path.relative(ROOT, ENV_DEV)}`)
  }
  let text = readText(ENV_DEV)
  let env = parseEnv(text)

  if (!env.INIT_ADMIN_PASSWORD) {
    const password = `Fba1_${randomBytes(24).toString("hex")}`
    text = upsertEnv(text, "INIT_ADMIN_PASSWORD", password)
    env.INIT_ADMIN_PASSWORD = password
    writeText(ENV_DEV, text)
    log("已生成 admin 随机密码并写入 .env.dev（后续启动复用）")
  }

  for (const key of ["DEV_BIND_HOST", "POSTGRES_PORT", "REDIS_PORT", "WEB_PORT", "API_PORT"]) {
    if (!env[key]) fail(`.env.dev 缺少 ${key}，请参考 ${path.relative(ROOT, ENV_TEMPLATE)} 补齐`)
  }
  return { text, env }
}

function isPortFree(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true))
    })
  })
}

// compose 容器名在 docker-compose.dev.yml 里是固定的。运行中容器的宿主端口
// 优先，避免 env 文件与容器实际映射不一致时连到另一套（空）数据库。
function runningContainerPort(container, internalPort) {
  const result = run("docker", ["inspect", container], { allowFail: true })
  if (!result.ok) return null
  try {
    const info = JSON.parse(result.stdout)[0]
    if (!info?.State?.Running) return null
    const bindings = info.NetworkSettings?.Ports?.[`${internalPort}/tcp`]
    const hostPort = Number(bindings?.[0]?.HostPort)
    return Number.isInteger(hostPort) && hostPort > 0 ? hostPort : null
  } catch {
    return null
  }
}

async function allocatePort(preferred, used, host) {
  let candidate = preferred
  for (let attempt = 0; attempt <= 100; attempt++) {
    if (candidate > 65535) break
    if (!used.has(candidate) && (await isPortFree(candidate, host))) {
      used.add(candidate)
      return candidate
    }
    candidate += 1
  }
  fail(`端口 ${preferred} 起连续 100 个端口都不可用，请检查本机占用情况`)
}

async function resolvePorts(env) {
  const used = new Set()
  const original = {
    POSTGRES_PORT: Number(env.POSTGRES_PORT),
    REDIS_PORT: Number(env.REDIS_PORT),
    WEB_PORT: Number(env.WEB_PORT),
    API_PORT: Number(env.API_PORT),
  }
  for (const [key, value] of Object.entries(original)) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) fail(`.env.dev 里的 ${key} 不是有效端口`)
  }

  const postgresFromContainer = runningContainerPort("fba_postgres", 5432)
  const redisFromContainer = runningContainerPort("fba_redis", 6379)
  const ports = {}
  ports.POSTGRES_PORT = postgresFromContainer ?? (await allocatePort(original.POSTGRES_PORT, used, HOST))
  used.add(ports.POSTGRES_PORT)
  ports.REDIS_PORT = redisFromContainer ?? (await allocatePort(original.REDIS_PORT, used, HOST))
  used.add(ports.REDIS_PORT)
  ports.WEB_PORT = await allocatePort(original.WEB_PORT, used, HOST)
  ports.API_PORT = await allocatePort(original.API_PORT, used, HOST)

  const changes = Object.entries(ports)
    .filter(([key, value]) => value !== original[key])
    .map(([key, value]) => [key, original[key], value])
  return { ports, changes }
}

function checkDependencies() {
  const modulesYaml = path.join(ROOT, "node_modules/.modules.yaml")
  const lockfile = path.join(ROOT, "pnpm-lock.yaml")
  const jsMissing =
    !existsSync(modulesYaml) ||
    !existsSync(lockfile) ||
    statSync(modulesYaml).mtimeMs < statSync(lockfile).mtimeMs
  if (jsMissing) {
    log("安装前端依赖（pnpm install --frozen-lockfile）…")
    run(PNPM, ["install", "--frozen-lockfile"], { stdio: "inherit" })
  } else {
    log("前端依赖已就绪")
  }

  const venvPython = path.join(ROOT, "apps/api/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python")
  if (!existsSync(venvPython)) {
    log("安装后端依赖（uv sync --group dev）…")
    run(PNPM, ["--filter", "api", "exec", UV, "sync", "--group", "dev"], { stdio: "inherit" })
  } else {
    log("后端依赖已就绪")
  }
}

function startInfrastructure(ports, bindHost) {
  log("启动 PostgreSQL / Redis（docker compose）…")
  run(
    "docker",
    ["compose", "--env-file", ENV_DEV, "-f", COMPOSE_FILE, "up", "-d"],
    { env: { DEV_BIND_HOST: bindHost, POSTGRES_PORT: String(ports.POSTGRES_PORT), REDIS_PORT: String(ports.REDIS_PORT) }, stdio: "inherit" },
  )
}

async function waitForInfrastructure(ports) {
  await waitFor("PostgreSQL / Redis 容器", async () => {
    for (const [container, name] of [
      ["fba_postgres", "PostgreSQL"],
      ["fba_redis", "Redis"],
    ]) {
      const result = run("docker", ["inspect", container], { allowFail: true })
      if (!result.ok) return { ok: false, error: `${name} 容器不存在` }
      try {
        const info = JSON.parse(result.stdout)[0]
        if (!info?.State?.Running) return { ok: false, error: `${name} 未运行` }
        const health = info.State?.Health?.Status
        if (health && health !== "healthy") return { ok: false, error: `${name} 健康检查 ${health}` }
      } catch {
        return { ok: false, error: `${name} 状态解析失败` }
      }
    }
    return { ok: true }
  }, 180000)
  log("PostgreSQL / Redis 已就绪")
}

function generateSecret() {
  return randomBytes(32).toString("hex")
}

function prepareApiEnv(ports) {
  if (!existsSync(API_ENV)) {
    if (!existsSync(API_ENV_TEMPLATE)) fail(`缺少模板 ${path.relative(ROOT, API_ENV_TEMPLATE)}`)
    writeText(API_ENV, readText(API_ENV_TEMPLATE))
    log("已生成 apps/api/backend/.env")
  }
  let text = readText(API_ENV)
  const before = text
  const current = parseEnv(text)

  // 用户显式切成 SQL Server / MySQL 时不覆盖数据库端口（那是另一条 compose 路径）
  if (!current.DATABASE_TYPE || current.DATABASE_TYPE === "postgresql") {
    text = upsertEnv(text, "DATABASE_HOST", HOST)
    text = upsertEnv(text, "DATABASE_PORT", String(ports.POSTGRES_PORT))
  }
  text = upsertEnv(text, "REDIS_HOST", HOST)
  text = upsertEnv(text, "REDIS_PORT", String(ports.REDIS_PORT))
  if (!current.TOKEN_SECRET_KEY || current.TOKEN_SECRET_KEY.includes("CHANGE_ME")) {
    text = upsertEnv(text, "TOKEN_SECRET_KEY", generateSecret())
  }
  if (text !== before) {
    writeText(API_ENV, text)
    log("已同步 apps/api/backend/.env 的地址与端口")
  }
}

// `fba init` 只负责建表灌种子，库本身必须先在 psql 里建好（--auto 才会建库，
// 但那条路会重新交互问 DB 配置并覆盖 .env，不适合这里）。
function ensureDatabaseExists(env) {
  const database = parseEnv(readText(API_ENV)).DATABASE_SCHEMA || "fba"
  const user = env.POSTGRES_USER || "postgres"
  const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/
  if (!identifier.test(database) || !identifier.test(user)) {
    fail("DATABASE_SCHEMA / POSTGRES_USER 含非法字符，拒绝拼进 SQL")
  }
  const psql = (sql) =>
    run("docker", ["exec", "fba_postgres", "psql", "-U", user, "-d", "postgres", "-tAc", sql], {
      allowFail: true,
    })
  const exists = psql(`SELECT 1 FROM pg_database WHERE datname='${database}'`)
  if (exists.ok && exists.stdout.trim() === "1") return
  log(`创建数据库 ${database}…`)
  const created = psql(`CREATE DATABASE ${database}`)
  if (!created.ok) {
    fail(`创建数据库 ${database} 失败：${[created.stderr, created.stdout].join(" ").trim()}`)
  }
}

async function initDatabase(password) {
  const current = run(PNPM, ["db:current"], { allowFail: true, timeout: 60000 })
  if (current.ok && /\d{6,}/.test(current.stdout)) {
    log("数据库已初始化，跳过建表")
    return
  }
  log("首次初始化数据库（建表 + 种子数据）…")
  const result = run(PNPM, ["db:init"], {
    env: { FBA_INIT_ADMIN_PASSWORD: password },
    input: "y\n",
    stdio: ["pipe", "inherit", "inherit"],
    timeout: 300000,
  })
  if (!result.ok) fail("数据库初始化失败，请根据上面的错误处理后重试")
  log("数据库初始化完成")
}

const children = []
let shuttingDown = false

function stopChildren(signal = "SIGTERM") {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of children) {
    if (child.exitCode !== null) continue
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      // 进程已经退出
    }
  }
}

function spawnApp(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: "inherit",
    detached: process.platform !== "win32",
  })
  child.on("error", (error) => console.error(`[start] ${name} 启动失败：${error.message}`))
  child.on("exit", (code) => {
    if (shuttingDown) return
    log(`${name} 已停止（退出码 ${code}）`)
    stopChildren()
    process.exitCode = code ?? 0
  })
  children.push(child)
  return child
}

function tcpReady(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port })
    const done = (ok) => {
      socket.destroy()
      resolve({ ok, error: ok ? "" : `端口 ${port} 未监听` })
    }
    socket.setTimeout(1000)
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    socket.once("timeout", () => done(false))
  })
}

async function httpReady(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) })
    return { ok: response.ok, error: response.ok ? "" : `HTTP ${response.status}` }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

async function waitFor(label, check, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  let lastError = ""
  while (Date.now() < deadline) {
    if (shuttingDown) fail(`${label} 等待期间收到退出信号`)
    for (const child of children) {
      if (child.exitCode !== null) fail(`应用进程提前退出（退出码 ${child.exitCode}），${label} 无法就绪`)
    }
    try {
      const result = await check()
      if (result.ok) return
      lastError = result.error ?? ""
    } catch (error) {
      lastError = error.message
    }
    await sleep(1000)
  }
  fail(`${label} 超时（${timeoutMs / 1000}s）${lastError ? `：${lastError}` : ""}`)
}

function printSummary(ports, changes, password) {
  const webUrl = `http://${HOST}:${ports.WEB_PORT}`
  const apiUrl = `http://${HOST}:${ports.API_PORT}`
  console.log("")
  console.log("  ✅ 开发环境已就绪")
  console.log(`  Web 管理后台：${webUrl}`)
  console.log(`  API 服务：    ${apiUrl}`)
  console.log(`  API 文档：    ${apiUrl}/docs`)
  console.log(`  登录账号：    admin`)
  console.log(`  登录密码：    ${password}`)
  if (changes.length) {
    const text = changes.map(([key, from, to]) => `${key} ${from} → ${to}`).join("，")
    console.log(`  端口已避让：  ${text}（已写回 .env.dev，下次启动复用）`)
  }
  console.log("  提示：Ctrl+C 停止 Web / API；PostgreSQL / Redis 容器保留。")
  console.log("")
}

async function main() {
  checkPreflight()

  const prepared = prepareDevEnv()
  let envText = prepared.text
  const env = prepared.env

  const { ports, changes } = await resolvePorts(env)
  if (changes.length) {
    for (const [key, , value] of changes) envText = upsertEnv(envText, key, String(value))
    writeText(ENV_DEV, envText)
    log(`端口已避让并写回 .env.dev：${changes.map(([key, from, to]) => `${key} ${from} → ${to}`).join("，")}`)
  } else {
    log(`端口已确定：Web ${ports.WEB_PORT} · API ${ports.API_PORT} · PostgreSQL ${ports.POSTGRES_PORT} · Redis ${ports.REDIS_PORT}`)
  }

  checkDependencies()
  startInfrastructure(ports, env.DEV_BIND_HOST)
  await waitForInfrastructure(ports)
  prepareApiEnv(ports)
  ensureDatabaseExists(env)
  await initDatabase(env.INIT_ADMIN_PASSWORD)

  const corsOrigins = JSON.stringify([
    `http://${HOST}:${ports.WEB_PORT}`,
    `http://localhost:${ports.WEB_PORT}`,
    `http://${HOST}`,
    "app://local",
  ])
  spawnApp("api", PNPM, ["--filter", "api", "exec", UV, "run", "python", "-m", "uvicorn", "backend.main:app", "--host", HOST, "--port", String(ports.API_PORT), "--reload", "--reload-dir", "backend"], {
    CORS_ALLOWED_ORIGINS: corsOrigins,
  })
  spawnApp("web", PNPM, ["--filter", "web", "dev"], {
    DEV_WEB_PORT: String(ports.WEB_PORT),
    VITE_API_BASE: `http://${HOST}:${ports.API_PORT}`,
  })

  log("等待 Web / API 就绪…")
  await waitFor("API 服务", async () => httpReady(`http://${HOST}:${ports.API_PORT}/health/ready`), 120000)
  await waitFor("Web 服务", () => tcpReady(ports.WEB_PORT), 120000)
  printSummary(ports, changes, env.INIT_ADMIN_PASSWORD)
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopChildren()
    process.exit(signal === "SIGINT" ? 130 : 143)
  })
}

main().catch((error) => {
  stopChildren()
  console.error(`[start] 启动失败：${error.message}`)
  process.exitCode = 1
})
