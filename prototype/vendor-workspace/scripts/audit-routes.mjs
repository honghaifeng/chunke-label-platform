#!/usr/bin/env node
/**
 * P3 验收脚本：47 个路由页面无 mock 残留。
 *
 * 判定口径：
 * - 路由页面 = `src/router/index.ts` 中被 `component:` 引用的 Vue 组件，
 *   去重后排除布局组件 AppShell，得到 47 个页面入口（与 README §4 一致）。
 * - 对每个页面做模块图遍历（@/ 别名、相对路径、.ts/.vue 扩展名），
 *   只要任一依赖路径或 import 说明符包含 `mock`，即判定为残留。
 * - 额外全量扫描 src，防止未挂载页面偷偷引用 mock。
 *
 * 用法：npm run audit:routes
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')
const ROUTER = join(SRC, 'router', 'index.ts')
const LAYOUTS = new Set(['AppShell'])

const routerSrc = readFileSync(ROUTER, 'utf8')
const components = [...routerSrc.matchAll(/component:\s*([A-Za-z0-9_]+)/g)].map((m) => m[1])
const pageComponents = [...new Set(components)].filter((name) => !LAYOUTS.has(name)).sort()

const problems = []

if (pageComponents.length !== 47) {
  problems.push(`路由页面数量为 ${pageComponents.length}，期望 47`)
}

function stripQuery(spec) {
  return spec.split('?')[0]
}

function resolveImport(spec, fromFile) {
  let base
  if (spec.startsWith('@/')) base = join(SRC, spec.slice(2))
  else if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec)
  else return null
  const candidates = [base, `${base}.ts`, `${base}.vue`, join(base, 'index.ts'), join(base, 'index.vue')]
  return candidates.find((p) => existsSync(p) && statSync(p).isFile()) || null
}

const visited = new Set()
function walk(file, chain) {
  if (visited.has(file)) return
  visited.add(file)
  if (file.includes('/mock/') || file.includes('\\mock\\')) {
    problems.push(`mock 模块被引用: ${relative(ROOT, file)} ← ${chain.join(' → ')}`)
    return
  }
  const src = readFileSync(file, 'utf8')
  for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    const spec = stripQuery(m[1])
    if (spec.includes('mock')) {
      problems.push(`mock import: ${spec} in ${relative(ROOT, file)}`)
      continue
    }
    const target = resolveImport(spec, file)
    if (target) walk(target, [...chain, spec])
  }
}

const routes = []
for (const name of pageComponents) {
  const file = join(SRC, 'views', `${name}.vue`)
  if (!existsSync(file)) {
    problems.push(`路由组件不存在: ${name} → ${relative(ROOT, file)}`)
    continue
  }
  walk(file, [name])
  routes.push({ component: name, file: relative(ROOT, file) })
}

// 全量兜底扫描：任何源码文件引用 mock 都算残留
for (const dir of [SRC]) {
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    for (const entry of readdirSync(cur)) {
      const p = join(cur, entry)
      if (statSync(p).isDirectory()) {
        if (entry === 'mock') problems.push(`存在 mock 目录: ${relative(ROOT, p)}`)
        else stack.push(p)
      } else if (/\.(ts|vue|js)$/.test(entry)) {
        const src = readFileSync(p, 'utf8')
        if (/from\s+['"][^'"]*mock/.test(src) || /import\s*\(\s*['"][^'"]*mock/.test(src)) {
          problems.push(`源码仍引用 mock: ${relative(ROOT, p)}`)
        }
      }
    }
  }
}

const report = {
  routerPages: pageComponents.length,
  expected: 47,
  mockResidue: problems.filter((p) => p.includes('mock')),
  problems,
  routes
}
console.log(JSON.stringify(report, null, 2))

if (problems.length) {
  console.error(`\n✗ P3 路由验收失败：${problems.length} 个问题`)
  process.exit(1)
}
console.log(`\n✓ P3 路由验收通过：${pageComponents.length} 个路由页面，0 mock 残留`)
