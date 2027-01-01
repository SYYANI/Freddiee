import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { practicePythonVersionLabel, type PracticeLocalServerState } from '../../shared/practice'
import { atomicWriteFile } from './files'
import { endpointURL, tokenEndpoint, type JupyterEndpoint } from './jupyter'

// A port of native `PracticeLocalJupyter.swift`: the Python environment and Jupyter server for
// running Artifacts code on this computer. The environment is a uv-managed venv under
// `Tools/Practice`, separate from the reader's own Python; the server listens on 127.0.0.1
// with a random port and token.

/** Packages every environment gets. `%pip install` in a cell adds more. */
export const practiceBasePackages = ['jupyter_server', 'ipykernel', 'numpy', 'matplotlib', 'pandas']
export const practicePythonVersion = practicePythonVersionLabel

export class PracticeRuntimeError extends Error {
  constructor(readonly code: 'setupFailed' | 'serverExited' | 'noFreePort' | 'remoteNotConfigured' | 'colabNotSignedIn', message: string) {
    super(message)
  }
}

export interface LocalRunResult { exitCode: number; output: string }

export interface PracticeLocalMessages {
  creatingEnvironment: (version: string) => string
  installing: (packages: string) => string
  installingUV: string
  startingServer: string
  setupFailed: (output: string) => string
  serverExited: (output: string) => string
  uvMissing: string
  noFreePort: string
}

export const englishLocalMessages: PracticeLocalMessages = {
  creatingEnvironment: (version) => `Creating a Python ${version} environment…`,
  installing: (packages) => `Installing ${packages}…`,
  installingUV: 'Installing uv…',
  startingServer: 'Starting the local Jupyter server…',
  setupFailed: (output) => `Setting up the Python environment failed:\n${output}`,
  serverExited: (output) => `The local Jupyter server did not start:\n${output}`,
  uvMissing: 'uv was not installed.',
  noFreePort: 'No free local port was found for the Jupyter server.'
}

export interface PracticeLocalDependencies {
  /** `Tools/Practice` below the app's data folder. */
  toolRoot: string
  platform?: NodeJS.Platform
  extraPackages: () => string[]
  messages: () => PracticeLocalMessages
  onState: (state: PracticeLocalServerState) => void
  /** Runs a tool to completion; injectable for tests. */
  run?: (executable: string, args: string[], environment: Record<string, string>, cwd: string) => Promise<LocalRunResult>
}

const isExecutable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function runProcess(executable: string, args: string[], environment: Record<string, string>, cwd: string): Promise<LocalRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = ''
    const append = (chunk: Buffer): void => {
      output += chunk.toString('utf8')
      if (output.length > 20_000) output = output.slice(-12_000)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', reject)
    child.on('close', (code) => resolve({ exitCode: code ?? -1, output }))
  })
}

/** Runs `jupyter_server` from the environment. The launcher exits when Freddie does, even after
 * a crash: its stdin is a pipe from Freddie that closes then (on every platform), and on POSIX
 * its parent changes too. Kernels follow their server through `JPY_PARENT_PID`. */
export const launcherScript = `import os, sys, threading, time
parent = os.getppid()
def watch_stdin():
    try:
        while sys.stdin.read(1):
            pass
    except Exception:
        pass
    os._exit(0)
def watch_parent():
    while True:
        time.sleep(2)
        if os.name != 'nt' and os.getppid() != parent:
            os._exit(0)
threading.Thread(target=watch_stdin, daemon=True).start()
threading.Thread(target=watch_parent, daemon=True).start()
from jupyter_server.serverapp import main
sys.exit(main())`

/** The token goes in `JUPYTER_TOKEN`, not the arguments, so it does not show in `ps`. */
export function serverArguments(port: number, rootDirectory: string): string[] {
  return [
    '-c', launcherScript,
    '--ServerApp.ip=127.0.0.1',
    `--ServerApp.port=${port}`,
    '--ServerApp.port_retries=0',
    '--ServerApp.open_browser=False',
    '--ServerApp.allow_remote_access=False',
    `--ServerApp.root_dir=${rootDirectory}`
  ]
}

/** Asks the system for an unused port on the loopback interface. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => port ? resolve(port) : reject(new Error('no port')))
    })
  })
}

export class PracticeLocalJupyter {
  private process?: ChildProcess
  private endpoint?: JupyterEndpoint
  private starting?: Promise<JupyterEndpoint>
  private preparing?: Promise<void>
  private outputTail = ''
  private currentState: PracticeLocalServerState = { state: 'stopped' }
  private readonly platform: NodeJS.Platform
  private readonly run: NonNullable<PracticeLocalDependencies['run']>

  constructor(private readonly deps: PracticeLocalDependencies) {
    this.platform = deps.platform ?? process.platform
    this.run = deps.run ?? runProcess
  }

  get state(): PracticeLocalServerState {
    return this.currentState
  }

  private setState(state: PracticeLocalServerState): void {
    this.currentState = state
    this.deps.onState(state)
  }

  get venvDirectory(): string {
    return join(this.deps.toolRoot, 'venv')
  }

  get pythonPath(): string {
    return this.platform === 'win32' ? join(this.venvDirectory, 'Scripts', 'python.exe') : join(this.venvDirectory, 'bin', 'python')
  }

  private get markerPath(): string {
    return join(this.deps.toolRoot, 'environment.json')
  }

  /** Packages already installed into the environment, from its marker file. */
  async installedPackages(): Promise<Set<string>> {
    try {
      const json = JSON.parse(await readFile(this.markerPath, 'utf8')) as { packages?: unknown }
      return new Set(Array.isArray(json.packages) ? json.packages.filter((item): item is string => typeof item === 'string') : [])
    } catch {
      return new Set()
    }
  }

  async isEnvironmentInstalled(): Promise<boolean> {
    if (!await isExecutable(this.pythonPath)) return false
    const installed = await this.installedPackages()
    return practiceBasePackages.every((name) => installed.has(name))
  }

  environmentVariables(): Record<string, string> {
    const root = this.deps.toolRoot
    const jupyter = join(root, 'jupyter')
    const venvBin = this.platform === 'win32' ? join(this.venvDirectory, 'Scripts') : join(this.venvDirectory, 'bin')
    const systemPath = this.platform === 'win32'
      ? [process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32', process.env.SystemRoot ?? 'C:\\Windows']
      : ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
    const environment: Record<string, string> = {
      UV_PYTHON_INSTALL_DIR: join(root, 'python'),
      UV_CACHE_DIR: join(root, 'cache'),
      // `!pip` and `%pip` in a cell install into the Artifacts environment.
      PATH: [venvBin, ...systemPath].join(delimiter),
      VIRTUAL_ENV: this.venvDirectory,
      JUPYTER_CONFIG_DIR: join(jupyter, 'config'),
      JUPYTER_DATA_DIR: join(jupyter, 'data'),
      JUPYTER_RUNTIME_DIR: join(jupyter, 'runtime'),
      IPYTHONDIR: join(jupyter, 'ipython'),
      MPLCONFIGDIR: join(jupyter, 'matplotlib'),
      PYTHONUNBUFFERED: '1',
      PYTHONNOUSERSITE: '1'
    }
    // Windows needs these to find its own libraries and a temp folder.
    if (this.platform === 'win32') {
      for (const key of ['SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'COMSPEC']) {
        if (process.env[key]) environment[key] = process.env[key]!
      }
    } else {
      if (process.env.HOME) environment.HOME = process.env.HOME
      if (process.env.TMPDIR) environment.TMPDIR = process.env.TMPDIR
    }
    return environment
  }

  /** A running server's endpoint, starting the environment and server if needed. */
  async start(notebookRoot: string): Promise<JupyterEndpoint> {
    if (this.endpoint && this.process && this.process.exitCode === null) return this.endpoint
    if (this.starting) return this.starting
    this.starting = this.launch(notebookRoot)
    try {
      const endpoint = await this.starting
      this.endpoint = endpoint
      this.setState({ state: 'running' })
      return endpoint
    } catch (error) {
      this.setState(isAbort(error) ? { state: 'stopped' } : { state: 'failed', message: error instanceof Error ? error.message : String(error) })
      throw error
    } finally {
      this.starting = undefined
    }
  }

  stop(): void {
    const child = this.process
    this.process = undefined
    this.endpoint = undefined
    child?.kill()
    this.setState({ state: 'stopped' })
  }

  /** Installs or updates the environment without starting the server. */
  async prepareEnvironment(): Promise<void> {
    if (this.starting || this.preparing) return
    this.preparing = this.ensureEnvironment()
    try {
      await this.preparing
      this.setState(this.process && this.process.exitCode === null ? { state: 'running' } : { state: 'stopped' })
    } catch (error) {
      this.setState({ state: 'failed', message: error instanceof Error ? error.message : String(error) })
    } finally {
      this.preparing = undefined
    }
  }

  /** Removes the environment; the next run installs it again. */
  async removeEnvironment(): Promise<void> {
    this.stop()
    for (const name of ['venv', 'environment.json']) await rm(join(this.deps.toolRoot, name), { recursive: true, force: true })
  }

  private async ensureEnvironment(): Promise<void> {
    const root = this.deps.toolRoot
    await mkdir(root, { recursive: true })
    const wanted = [...new Set([...practiceBasePackages, ...this.deps.extraPackages()])]
    const installed = await this.installedPackages()
    const hasVenv = await isExecutable(this.pythonPath)
    const missing = wanted.filter((name) => !installed.has(name))
    if (hasVenv && !missing.length) return

    const messages = this.deps.messages()
    const uv = await this.locateOrInstallUV()
    const environment = this.environmentVariables()
    if (!hasVenv) {
      this.setState({ state: 'preparing', message: messages.creatingEnvironment(practicePythonVersion) })
      await this.runChecked(uv, ['venv', '--seed', '--python', practicePythonVersion, this.venvDirectory], environment)
    }
    const toInstall = hasVenv ? missing : wanted
    this.setState({ state: 'preparing', message: messages.installing(toInstall.join(', ')) })
    await this.runChecked(uv, ['pip', 'install', '--python', this.pythonPath, ...toInstall], environment)
    const packages = [...new Set([...installed, ...toInstall])].sort()
    await atomicWriteFile(this.markerPath, `${JSON.stringify({ packages, python: practicePythonVersion })}\n`)
  }

  private async runChecked(executable: string, args: string[], environment: Record<string, string>): Promise<void> {
    const result = await this.run(executable, args, environment, this.deps.toolRoot)
    if (result.exitCode !== 0) throw new PracticeRuntimeError('setupFailed', this.deps.messages().setupFailed(result.output.slice(-1200)))
  }

  /** A uv already on this computer, or a fresh install into `Tools/Practice/bin`. */
  private async locateOrInstallUV(): Promise<string> {
    const executable = this.platform === 'win32' ? 'uv.exe' : 'uv'
    const home = homedir()
    const candidates = [
      join(this.deps.toolRoot, 'bin', executable),
      join(home, '.local', 'bin', executable),
      join(home, '.cargo', 'bin', executable),
      ...(this.platform === 'win32' ? [] : ['/opt/homebrew/bin/uv', '/usr/local/bin/uv', '/usr/bin/uv'])
    ]
    for (const candidate of candidates) if (await isExecutable(candidate)) return candidate
    this.setState({ state: 'preparing', message: this.deps.messages().installingUV })
    const bin = join(this.deps.toolRoot, 'bin')
    await mkdir(bin, { recursive: true })
    if (this.platform === 'win32') {
      const command = `$env:UV_INSTALL_DIR='${bin.replace(/'/g, "''")}'; $env:INSTALLER_NO_MODIFY_PATH='1'; irm https://astral.sh/uv/install.ps1 | iex`
      await this.runChecked('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'ByPass', '-Command', command], this.environmentVariables())
    } else {
      const script = `curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR='${bin.replace(/'/g, "'\\''")}' INSTALLER_NO_MODIFY_PATH=1 sh`
      await this.runChecked('/bin/sh', ['-c', script], { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...(process.env.HOME ? { HOME: process.env.HOME } : {}) })
    }
    const uv = join(bin, executable)
    if (!await isExecutable(uv)) throw new PracticeRuntimeError('setupFailed', this.deps.messages().setupFailed(this.deps.messages().uvMissing))
    return uv
  }

  private async launch(notebookRoot: string): Promise<JupyterEndpoint> {
    await this.ensureEnvironment()
    const messages = this.deps.messages()
    this.setState({ state: 'preparing', message: messages.startingServer })
    await mkdir(notebookRoot, { recursive: true })
    let port: number
    try {
      port = await freeLoopbackPort()
    } catch {
      throw new PracticeRuntimeError('noFreePort', messages.noFreePort)
    }
    const token = randomBytes(32).toString('hex')
    this.outputTail = ''
    const child = spawn(this.pythonPath, serverArguments(port, notebookRoot), {
      cwd: notebookRoot,
      env: { ...this.environmentVariables(), JUPYTER_TOKEN: token },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const append = (chunk: Buffer): void => {
      this.outputTail += chunk.toString('utf8')
      if (this.outputTail.length > 6000) this.outputTail = this.outputTail.slice(-4000)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('exit', () => {
      if (this.process !== child) return
      this.process = undefined
      this.endpoint = undefined
      if (this.currentState.state === 'running') this.setState({ state: 'stopped' })
    })
    this.process = child

    const endpoint = tokenEndpoint(token, `http://127.0.0.1:${port}/`)
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null || this.process !== child) {
        throw new PracticeRuntimeError('serverExited', messages.serverExited(this.outputTail.slice(-1500)))
      }
      if (await isReady(endpoint)) return endpoint
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    child.kill()
    throw new PracticeRuntimeError('serverExited', messages.serverExited(this.outputTail.slice(-1500)))
  }
}

async function isReady(endpoint: JupyterEndpoint): Promise<boolean> {
  try {
    const response = await fetch(endpointURL(endpoint, 'api/status'), { headers: await endpoint.headers(), signal: AbortSignal.timeout(2000) })
    return response.status === 200
  } catch {
    return false
  }
}

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'
