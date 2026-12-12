import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const guides = (await readdir(resolve(root, 'docs'))).filter((file) => file.endsWith('.md'))
const project = await mkdtemp(resolve(root, '.docs-check-'))
const files = new Set()

try {
  // Compile the examples together against the package exports built by pnpm check.
  for (const page of ['README.md', ...guides.map((file) => `docs/${file}`)]) {
    const source = await readFile(resolve(root, page), 'utf8')
    for (const [, code] of source.matchAll(/^```tsx?\r?\n([\s\S]*?)^```/gm)) {
      const name = code.match(/^\/\/ ((?:[\w-]+\/)*[\w.-]+\.tsx?)\r?\n/)?.[1]
      if (!name) throw new Error(`${page}: give each TypeScript block a // path/file.ts comment.`)
      const file = resolve(project, name)
      if (files.has(file)) throw new Error(`${page}: duplicate example ${name}.`)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, code)
      files.add(file)
    }
    if (page === 'README.md') {
      for (const name of ['main/counter.ts', 'main/index.ts', 'preload.ts', 'renderer/Counter.tsx']) {
        if (!files.has(resolve(project, name))) throw new Error(`Missing quick start example: ${name}.`)
      }
    }
  }

  const program = ts.createProgram([...files], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    noEmit: true,
    strict: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noUncheckedSideEffectImports: true,
    verbatimModuleSyntax: true,
    skipLibCheck: true,
    types: ['node'],
  })
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length) {
    console.error(
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: () => project,
        getNewLine: () => '\n',
      }),
    )
    process.exitCode = 1
  } else {
    console.log(`Type-checked ${files.size} documentation examples.`)
  }
} finally {
  await rm(project, { recursive: true, force: true })
}
