import Gitignore from '../src/index'
import { execFileSync, spawnSync } from 'child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import Path from 'path'
import { expect } from 'chai'
import { it } from 'mocha'

for (const mode of ['sync', 'async'] as const) {
  it(`matches Git in a main checkout and its linked worktree (${mode})`, async () => {
    const dir = realpathSync(
      mkdtempSync(Path.join(tmpdir(), 'gitignore-worktree-'))
    )
    const main = Path.join(dir, 'main')
    const worktree = Path.join(main, 'sandboxes', 'linked')
    const env = { ...process.env }
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    delete env.GIT_COMMON_DIR
    delete env.GIT_INDEX_FILE
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: main, env, stdio: 'ignore' })
    try {
      mkdirSync(main)
      git('init', '-q')
      writeFileSync(
        Path.join(main, '.gitignore'),
        'sandboxes/\nbuild-output/\n'
      )
      writeFileSync(Path.join(main, 'main.ts'), 'export {};\n')
      git('add', '.')
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'fixture'
      )
      git('worktree', 'add', '--detach', worktree, 'HEAD')
      writeFileSync(
        Path.join(main, '.git', 'info', 'exclude'),
        'local-only.txt\n'
      )

      const paths: [string, boolean][] = [
        ['main.ts', false],
        ['new.ts', false],
        ['build-output/log.txt', true],
        ['local-only.txt', true],
        ['.git', true],
      ]
      if (mode === 'async') {
        // Git accepts relative gitfile paths too. Keep the real shared administrative directory.
        const gitfile = Path.join(worktree, '.git')
        const absolute = readFileSync(gitfile, 'utf8')
          .slice('gitdir: '.length)
          .trimEnd()
        writeFileSync(gitfile, `gitdir: ${Path.relative(worktree, absolute)}\n`)
      }
      const gitignore = new Gitignore({ env })
      for (const cwd of [worktree, main]) {
        const cases: [string, boolean][] =
          cwd === main ? [...paths, ['sandboxes/ordinary/new.ts', true]] : paths
        for (const [path, ignored] of cases) {
          if (path !== '.git') {
            const result = spawnSync(
              'git',
              ['check-ignore', '--no-index', '--quiet', '--', path],
              { cwd, env }
            )
            expect(result.status, result.stderr.toString()).to.equal(
              ignored ? 0 : 1
            )
          }
          const absolute = Path.join(cwd, path)
          const actual =
            mode === 'sync' ?
              gitignore.ignoresSync(absolute)
            : await gitignore.ignores(absolute)
          expect(actual, absolute).to.equal(ignored)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
