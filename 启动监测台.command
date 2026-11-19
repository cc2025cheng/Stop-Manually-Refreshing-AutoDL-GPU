#!/bin/bash
set -e
cd -- "$(dirname -- "$0")"
export PATH="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}:/opt/homebrew/bin:/usr/local/bin"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1 ||
   ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo '请安装 Node.js 22 或更新版本，确认终端能运行 node 和 npm，再打开启动脚本。' >&2
  exit 1
fi

# 按锁文件安装两个 Playwright 包，避免更新源码后混用旧版浏览器驱动。
if ! node -e '
  const { packages } = require("./package-lock.json");
  for (const name of ["playwright", "playwright-core"]) {
    const dir = "node_modules/" + name;
    if (require("./" + dir + "/package.json").version !== packages[dir].version) process.exit(1);
  }
' 2>/dev/null; then
  npm ci
fi
if ! node --input-type=module -e 'import { existsSync } from "node:fs"; import { chromium } from "playwright"; process.exit(existsSync(chromium.executablePath()) ? 0 : 1)'; then
  npm run browser:install
fi
exec node src/server.mjs
