import createIgnore, { Ignore } from 'ignore'
import fs from 'fs'
import { promisify } from 'util'
import Path from 'path'
import { spawnSync } from 'child_process'
import { spawn } from 'promisify-child-process'

export interface FsStats {
  isFile(): boolean
  isDirectory(): boolean
}

export interface Fs {
  stat(path: string): Promise<FsStats>
  readFile(
    path: string,

    options?: string | { encoding?: string; flag?: string; signal?: any }
  ): Promise<string>
  statSync(path: string): FsStats
  readFileSync(
    path: string,
    options?: string | { encoding?: string; flag?: string }
  ): string
}

const defaultFs: Fs = {
  stat: promisify(fs.stat),
  statSync: fs.statSync,
  readFile: promisify(fs.readFile),
  readFileSync: fs.readFileSync,
}
export interface Git {
  getCoreExcludesFile(options: { cwd: string }): Promise<string | undefined>
  getCoreExcludesFileSync(options: { cwd: string }): string | undefined
}

const defaultGit: Git = {
  async getCoreExcludesFile({
    cwd,
  }: {
    cwd: string
  }): Promise<string | undefined> {
    try {
      const { stdout } = await spawn(
        'git',
        ['config', '--get', 'core.excludesFile'],
        {
          cwd,
          maxBuffer: 1024 * 1024,
        }
      )
      return stdout?.toString().trim()
    } catch {
      return undefined
    }
  },
  getCoreExcludesFileSync({ cwd }: { cwd: string }) {
    try {
      return spawnSync('git', ['config', '--get', 'core.excludesFile'], {
        cwd,
        maxBuffer: 1024 * 1024,
      })
        .stdout.toString()
        .trim()
    } catch {
      return undefined
    }
  },
}

function normalizeInputPath(path: string): string {
  const result = Path.normalize(Path.resolve(path))
  return path.endsWith('/') ? result + '/' : result
}

function relativePath(from: string, to: string): string {
  return to.endsWith('/') ?
      Path.relative(from, to) + '/'
    : Path.relative(from, to)
}

class DirectoryEntry {
  ignore: Ignore
  rootDir: string
  loadedRules: string[] = []

  constructor(rootDir: string) {
    this.rootDir = rootDir
    this.ignore = createIgnore()
  }

  ignores(path: string): boolean {
    return (
      path !== this.rootDir &&
      this.ignore.ignores(relativePath(this.rootDir, path))
    )
  }

  add(
    rules: DirectoryEntry | string[],
    options?: { addToLoadedRules?: boolean }
  ): void {
    if (rules instanceof DirectoryEntry) {
      this.add(rules.loadedRules, options)
    } else {
      if (options?.addToLoadedRules !== false)
        for (const rule of rules) this.loadedRules.push(rule)
      this.ignore.add(rules)
    }
  }
}

function prefixGitignoreRules(
  rules: string[],
  rulesDir: string,
  rootDir: string
): string[] {
  const prefix = Path.relative(rootDir, rulesDir).replace(/\\/g, '/')
  return rules.map(function prefixRule(rule: string): string {
    if (rule.startsWith('#') || !/\S/.test(rule)) return rule
    if (rule.startsWith('!')) return '!' + prefixRule(rule.substring(1))
    return /\/\S/.test(rule) ?
        `${prefix}/${rule.replace(/^\//, '')}`
      : `${prefix}/**/${rule}`
  })
}

export default class Gitignore {
  private fs: Fs
  private git: Git
  private env: Record<string, string | undefined>
  private directories: { [K in string]?: DirectoryEntry } = {}
  private directoriesAsync: { [K in string]?: Promise<DirectoryEntry> } = {}
  private initialRules: string[] | undefined
  private finalRules: string[] | undefined

  constructor({
    fs = defaultFs,
    git = defaultGit,
    env = process.env,
    initialRules,
    finalRules,
  }: {
    fs?: Fs
    git?: Git
    env?: Record<string, string | undefined>
    initialRules?: string[]
    finalRules?: string[]
  } = {}) {
    this.fs = fs
    this.git = git
    this.env = env
    this.initialRules = initialRules
    this.finalRules = finalRules
  }

  clearCache(): void {
    this.directories = {}
    this.directoriesAsync = {}
  }

  async ignores(path: string): Promise<boolean> {
    path = normalizeInputPath(path)
    const dirEntry = await this.getDirectoryEntry(
      path.endsWith('/') ? Path.dirname(path) : path
    )
    return dirEntry.ignores(path)
  }

  ignoresSync(path: string): boolean {
    path = normalizeInputPath(path)
    const dirEntry = this.getDirectoryEntrySync(
      path.endsWith('/') ? Path.dirname(path) : path
    )
    return dirEntry.ignores(path)
  }

  private getDirectoryEntrySync(dir: string): DirectoryEntry {
    let cached = this.directories[dir]
    if (!cached) {
      cached = this.createDirectoryEntrySync(dir)
      this.directories[dir] = cached
      this.directoriesAsync[dir] = Promise.resolve(cached)
    }
    return cached
  }

  private async getDirectoryEntry(dir: string): Promise<DirectoryEntry> {
    let cached = this.directoriesAsync[dir]
    if (!cached) {
      cached = this.createDirectoryEntry(dir)
      this.directoriesAsync[dir] = cached
      cached.then(
        (entry) => {
          if (this.directoriesAsync[dir] === cached)
            this.directories[dir] = entry
        },
        () => {}
      )
    }
    return cached
  }

  private createDirectoryEntrySync(dir: string): DirectoryEntry {
    const gitDir = this.gitDirectorySync(dir)
    if (this.isRoot(dir) || gitDir) {
      return this.createRootDirectoryEntrySync(dir, gitDir)
    }
    const parentEntry = this.getDirectoryEntrySync(Path.dirname(dir))
    const gitignore = Path.join(dir, '.gitignore')
    if (parentEntry.ignores(dir + '/') || !this.isFileSync(gitignore))
      return parentEntry
    const { rootDir } = parentEntry
    const entry = new DirectoryEntry(rootDir)
    if (this.initialRules)
      entry.add(this.initialRules, { addToLoadedRules: false })
    entry.add(parentEntry)
    const gitignoreRules = this.parseGitignoreSync(gitignore)
    entry.add(prefixGitignoreRules(gitignoreRules, dir, rootDir))
    if (this.finalRules) entry.add(this.finalRules, { addToLoadedRules: false })
    return entry
  }

  private async createDirectoryEntry(dir: string): Promise<DirectoryEntry> {
    const gitDir = await this.gitDirectory(dir)
    if (this.isRoot(dir) || gitDir) {
      return await this.createRootDirectoryEntry(dir, gitDir)
    }
    const parentEntry = await this.getDirectoryEntry(Path.dirname(dir))
    const gitignore = Path.join(dir, '.gitignore')
    if (parentEntry.ignores(dir + '/') || !(await this.isFile(gitignore)))
      return parentEntry
    const { rootDir } = parentEntry
    const entry = new DirectoryEntry(rootDir)
    if (this.initialRules)
      entry.add(this.initialRules, { addToLoadedRules: false })
    entry.add(parentEntry)
    const gitignoreRules = await this.parseGitignore(gitignore)
    entry.add(prefixGitignoreRules(gitignoreRules, dir, rootDir))
    if (this.finalRules) entry.add(this.finalRules, { addToLoadedRules: false })
    return entry
  }

  private getGitDir(): string | undefined {
    const { GIT_DIR } = this.env
    return GIT_DIR ? Path.resolve(GIT_DIR) : undefined
  }

  private createRootDirectoryEntrySync(
    dir: string,
    gitDir?: string
  ): DirectoryEntry {
    const entry = new DirectoryEntry(dir)
    if (this.initialRules)
      entry.add(this.initialRules, { addToLoadedRules: false })
    entry.add(['.git'])
    const addGitignoreRules = (file: string) => {
      let rules
      try {
        rules = this.parseGitignoreSync(file)
      } catch {
        return
      }
      entry.add(rules)
    }
    const coreExcludesFile = this.git.getCoreExcludesFileSync({ cwd: dir })
    if (coreExcludesFile) addGitignoreRules(coreExcludesFile)
    const commonDir = this.commonGitDirectorySync(
      gitDir ?? Path.join(dir, '.git')
    )
    addGitignoreRules(Path.join(commonDir, 'info', 'exclude'))
    addGitignoreRules(Path.join(dir, '.gitignore'))
    if (this.finalRules) entry.add(this.finalRules, { addToLoadedRules: false })
    return entry
  }

  private async createRootDirectoryEntry(
    dir: string,
    gitDir?: string
  ): Promise<DirectoryEntry> {
    const entry = new DirectoryEntry(dir)
    if (this.initialRules)
      entry.add(this.initialRules, { addToLoadedRules: false })
    entry.add(['.git'])
    const addGitignoreRules = async (file: string): Promise<void> => {
      let rules
      try {
        rules = await this.parseGitignore(file)
      } catch {
        return
      }
      entry.add(rules)
    }
    const coreExcludesFile = await this.git.getCoreExcludesFile({ cwd: dir })
    if (coreExcludesFile) await addGitignoreRules(coreExcludesFile)
    const commonDir = await this.commonGitDirectory(
      gitDir ?? Path.join(dir, '.git')
    )
    await addGitignoreRules(Path.join(commonDir, 'info', 'exclude'))
    await addGitignoreRules(Path.join(dir, '.gitignore'))
    if (this.finalRules) entry.add(this.finalRules, { addToLoadedRules: false })
    return entry
  }

  private parseGitignoreSync(path: string): string[] {
    return this.fs.readFileSync(path, 'utf8').split(/\r\n?|\n/gm)
  }

  private async parseGitignore(path: string): Promise<string[]> {
    return (await this.fs.readFile(path, 'utf8')).split(/\r\n?|\n/gm)
  }

  private isFileSync(path: string): boolean {
    try {
      const stats = this.fs.statSync(path)
      return stats.isFile()
    } catch {
      return false
    }
  }
  private async isFile(path: string): Promise<boolean> {
    try {
      const stats = await this.fs.stat(path)
      return stats.isFile()
    } catch {
      return false
    }
  }

  private isDirectorySync(path: string): boolean {
    try {
      const stats = this.fs.statSync(path)
      return stats.isDirectory()
    } catch {
      return false
    }
  }

  private async isDirectory(path: string): Promise<boolean> {
    try {
      const stats = await this.fs.stat(path)
      return stats.isDirectory()
    } catch {
      return false
    }
  }

  private isRoot(dir: string): boolean {
    return dir === Path.parse(dir).root
  }

  // Linked worktrees and submodules store a gitfile instead of a .git directory.
  private resolveGitFile(
    gitFile: string,
    contents: string
  ): string | undefined {
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(contents)
    return match?.[1] ?
        Path.resolve(Path.dirname(gitFile), match[1])
      : undefined
  }

  private gitDirectorySync(dir: string): string | undefined {
    const explicit = this.getGitDir()
    if (explicit && dir !== Path.dirname(explicit)) return undefined
    const dotGit = explicit ?? Path.join(dir, '.git')
    try {
      const stats = this.fs.statSync(dotGit)
      if (stats.isDirectory()) return dotGit
      if (stats.isFile()) {
        const target = this.resolveGitFile(
          dotGit,
          this.fs.readFileSync(dotGit, 'utf8')
        )
        if (target && this.isDirectorySync(target)) return target
      }
    } catch {
      // An explicitly configured GIT_DIR still defines the root if it cannot be read.
    }
    return explicit
  }

  private async gitDirectory(dir: string): Promise<string | undefined> {
    const explicit = this.getGitDir()
    if (explicit && dir !== Path.dirname(explicit)) return undefined
    const dotGit = explicit ?? Path.join(dir, '.git')
    try {
      const stats = await this.fs.stat(dotGit)
      if (stats.isDirectory()) return dotGit
      if (stats.isFile()) {
        const target = this.resolveGitFile(
          dotGit,
          await this.fs.readFile(dotGit, 'utf8')
        )
        if (target && (await this.isDirectory(target))) return target
      }
    } catch {
      // An explicitly configured GIT_DIR still defines the root if it cannot be read.
    }
    return explicit
  }

  // A linked worktree has private administrative data but shares info/exclude with its common directory.
  private commonGitDirectorySync(gitDir: string): string {
    try {
      const common = this.fs
        .readFileSync(Path.join(gitDir, 'commondir'), 'utf8')
        .replace(/[\r\n]+$/, '')
      return common ? Path.resolve(gitDir, common) : gitDir
    } catch {
      return gitDir
    }
  }

  private async commonGitDirectory(gitDir: string): Promise<string> {
    try {
      const common = (
        await this.fs.readFile(Path.join(gitDir, 'commondir'), 'utf8')
      ).replace(/[\r\n]+$/, '')
      return common ? Path.resolve(gitDir, common) : gitDir
    } catch {
      return gitDir
    }
  }
}
