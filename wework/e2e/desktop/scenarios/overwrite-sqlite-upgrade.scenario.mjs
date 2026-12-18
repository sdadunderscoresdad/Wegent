import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, createReadStream, existsSync, openSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { waitForSnapshot } from '../modules/conversation-layout.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  confirmLocalProjectName,
  MACOS_LAUNCH_SERVICES_REGISTER,
} from '../modules/shared.mjs'
import {
  waitForFolderPathReady,
  waitForFolderPickerInitialized,
} from '../modules/workspace-flows.mjs'

const execFileAsync = promisify(execFile)

async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function installMacosDmg(dmgPath, targetAppBundle, appIdentifier) {
  const mountPoint = await mkdtemp(join(tmpdir(), 'wework-dmg-mount-'))
  try {
    await execFileAsync(
      'hdiutil',
      ['attach', '-nobrowse', '-readonly', '-mountpoint', mountPoint, dmgPath],
      { timeout: 120_000 }
    )
    const entries = await readdir(mountPoint)
    const appBundle = entries.find(entry => entry.endsWith('.app'))
    assert.ok(appBundle, `No .app bundle found inside DMG ${dmgPath}`)
    await rm(targetAppBundle, { recursive: true, force: true })
    await mkdir(dirname(targetAppBundle), { recursive: true })
    await execFileAsync('ditto', [join(mountPoint, appBundle), targetAppBundle], {
      timeout: 180_000,
    })
    await execFileAsync('xattr', ['-cr', targetAppBundle], { timeout: 60_000 }).catch(() => {})
    if (appIdentifier) {
      await execFileAsync(
        '/usr/libexec/PlistBuddy',
        [
          '-c',
          `Set :CFBundleIdentifier ${appIdentifier}`,
          join(targetAppBundle, 'Contents', 'Info.plist'),
        ],
        { timeout: 30_000 }
      )
      await execFileAsync('codesign', ['--force', '--deep', '--sign', '-', targetAppBundle], {
        timeout: 180_000,
      })
    }
    await execFileAsync(MACOS_LAUNCH_SERVICES_REGISTER, ['-f', targetAppBundle], {
      timeout: 60_000,
    })
    return join(targetAppBundle, 'Contents', 'MacOS', 'WeWork')
  } finally {
    await execFileAsync('hdiutil', ['detach', mountPoint, '-force'], { timeout: 60_000 }).catch(
      () => {}
    )
    await rm(mountPoint, { recursive: true, force: true }).catch(() => {})
  }
}

async function installWindowsSetup(setupPath, expectedExecutable) {
  await execFileAsync(setupPath, ['/S'], { windowsHide: true, timeout: 300_000 })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      const info = await stat(expectedExecutable)
      if (info.isFile()) return expectedExecutable
    } catch {
      /* Installer is finalizing files. */
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Windows installer did not produce ${expectedExecutable}`)
}

async function overwriteInstall(installerPath, targetAppBundle, appIdentifier, expectedExecutable) {
  if (process.platform === 'darwin') {
    return installMacosDmg(installerPath, targetAppBundle, appIdentifier)
  }
  if (process.platform === 'win32') {
    return installWindowsSetup(installerPath, expectedExecutable)
  }
  throw new Error(`Unsupported overwrite verification platform: ${process.platform}`)
}

function hasSqliteMigrationMarker(executorHome) {
  const dbPath = join(executorHome, 'data', 'tasks.sqlite')
  if (!existsSync(dbPath)) return false
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runtime_work_import'")
      .get()
    if (!table) return false
    const marker = db.prepare('SELECT version FROM runtime_work_import').get()
    return marker?.version === 1
  } finally {
    db.close()
  }
}

function readSqliteTaskIds(executorHome) {
  const dbPath = join(executorHome, 'data', 'tasks.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
  try {
    return db
      .prepare('SELECT task_id FROM runtime_work_tasks')
      .all()
      .map(row => row.task_id)
  } finally {
    db.close()
  }
}

function flattenRuntimeTaskIds(listResponse) {
  const ids = new Set()
  const addFromWorkspaces = workspaces => {
    if (!workspaces) return
    const items = Array.isArray(workspaces) ? workspaces : Object.values(workspaces)
    for (const workspace of items) {
      for (const task of workspace?.tasks ?? []) {
        const id = task?.taskId ?? task?.task_id
        if (id) ids.add(id)
      }
    }
  }
  addFromWorkspaces(listResponse?.workspaces)
  addFromWorkspaces(listResponse?.chats)
  for (const project of listResponse?.projects ?? []) {
    addFromWorkspaces(project?.deviceWorkspaces)
  }
  return [...ids]
}

async function copyDirectoryWithRetry(source, destination) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(destination, { recursive: true, force: true })
      if (existsSync(source)) {
        await cp(source, destination, { recursive: true })
      }
      return
    } catch (error) {
      if (attempt === 19) throw error
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
}

const STORAGE_SUBDIRS = ['runtime-work', 'data']

async function backupStorageState(executorHome, backupDir) {
  await mkdir(backupDir, { recursive: true })
  for (const subdir of STORAGE_SUBDIRS) {
    await copyDirectoryWithRetry(join(executorHome, subdir), join(backupDir, subdir))
  }
}

async function restoreStorageState(backupDir, executorHome) {
  for (const subdir of STORAGE_SUBDIRS) {
    await copyDirectoryWithRetry(join(backupDir, subdir), join(executorHome, subdir))
  }
}

function connectLegacyExecutorSocket(endpoint, token, timeoutMs = 5_000) {
  return new Promise((resolveConnection, rejectConnection) => {
    const socket = createConnection(endpoint)
    socket.setEncoding('utf8')
    let buffer = ''
    let authenticated = false
    let settled = false
    const pending = new Map()
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      rejectConnection(new Error(`Legacy executor socket timed out connecting to ${endpoint}`))
    }, timeoutMs)
    timer.unref()
    const failAll = error => {
      for (const { reject, timer: reqTimer } of pending.values()) {
        clearTimeout(reqTimer)
        reject(error)
      }
      pending.clear()
      if (!settled) {
        settled = true
        clearTimeout(timer)
        rejectConnection(error)
      }
    }
    const connection = {
      request(method, params = {}, requestTimeoutMs = 30_000) {
        const id = randomUUID()
        return new Promise((res, rej) => {
          const reqTimer = setTimeout(() => {
            pending.delete(id)
            rej(new Error(`Legacy executor RPC ${method} timed out`))
          }, requestTimeoutMs)
          reqTimer.unref()
          pending.set(id, { resolve: res, reject: rej, timer: reqTimer })
          socket.write(`${JSON.stringify({ type: 'request', id, method, params })}\n`)
        })
      },
      close() {
        socket.destroy()
      },
    }
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ type: 'authenticate', token, protocol_version: 1 })}\n`)
    })
    socket.on('data', chunk => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const message = JSON.parse(line)
        if (!authenticated) {
          if (message.type === 'authenticated' && message.ok === true) {
            authenticated = true
            settled = true
            clearTimeout(timer)
            resolveConnection(connection)
          } else {
            failAll(new Error(`Legacy executor authentication failed: ${line}`))
            socket.destroy()
          }
          continue
        }
        if (message.type === 'response' && typeof message.id === 'string') {
          const entry = pending.get(message.id)
          if (!entry) continue
          pending.delete(message.id)
          clearTimeout(entry.timer)
          if (message.ok === true) entry.resolve(message.result)
          else entry.reject(new Error(message.error?.message || `RPC error: ${line}`))
        }
      }
    })
    socket.once('error', failAll)
    socket.once('close', () => failAll(new Error('Legacy executor socket closed')))
  })
}

async function startLegacyV071Executor({
  binaryPath,
  codexBinaryPath,
  executorHome,
  logPath,
  baseEnvironment = {},
}) {
  const nonce = randomBytes(6).toString('hex')
  const user = process.getuid?.() ?? 'user'
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\wework-legacy-v071-${nonce}`
      : join('/tmp', `wegent-executor-${user}`, `v071-${nonce}.sock`)
  if (process.platform !== 'win32') {
    await mkdir(dirname(endpoint), { recursive: true, mode: 0o700 })
  }
  const token = randomBytes(24).toString('base64url')
  const ownerToken = randomBytes(24).toString('base64url')
  const bundledCodex =
    codexBinaryPath && existsSync(codexBinaryPath)
      ? codexBinaryPath
      : join(dirname(binaryPath), process.platform === 'win32' ? 'codex.exe' : 'codex')
  const env = {
    ...process.env,
    ...baseEnvironment,
    WEGENT_EXECUTOR_HOME: executorHome,
    WEWORK_DESKTOP_DATA_SCHEMA: '2',
    WEGENT_APP_IPC_ENDPOINT: endpoint,
    WEGENT_APP_IPC_TOKEN: token,
    WEGENT_APP_IPC_OWNER_TOKEN: ownerToken,
    WEGENT_APP_IPC_DEVICE_ID: 'legacy-v071-writer',
    DEVICE_ID: 'device-legacy-v071-writer',
    WEGENT_RUNTIME_INSTANCE_ID: 'runtime-legacy-v071-writer',
    DEVICE_NAME: 'Legacy v0.7.1 Writer',
    ...(existsSync(bundledCodex)
      ? { CODEX_BINARY_PATH: bundledCodex, CODEX_BIN: bundledCodex }
      : {}),
  }
  delete env.WEGENT_APP_LIFECYCLE_FD
  const logFd = openSync(logPath, 'w')
  let child
  try {
    child = spawn(binaryPath, [], {
      env,
      stdio: ['ignore', logFd, logFd],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
  } finally {
    closeSync(logFd)
  }
  const readLog = async () => readFile(logPath, 'utf8').catch(() => '')
  const killTree = async () => {
    if (!child.pid) return
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 15_000,
      }).catch(() => {})
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          /* Already exited. */
        }
      }
    }
  }
  const exited = new Promise(resolveExit => {
    child.once('exit', (code, sig) => resolveExit({ code, sig }))
  })
  const deadline = Date.now() + 25_000
  let ownerConnection = null
  let rpcConnection = null
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Legacy v0.7.1 executor exited early (${child.exitCode}): ${await readLog()}`)
    }
    try {
      ownerConnection = await connectLegacyExecutorSocket(endpoint, ownerToken, 2_000)
      rpcConnection = await connectLegacyExecutorSocket(endpoint, token, 2_000)
      break
    } catch {
      ownerConnection?.close()
      ownerConnection = null
      rpcConnection?.close()
      rpcConnection = null
      await new Promise(resolveDelay => setTimeout(resolveDelay, 150))
    }
  }
  if (!ownerConnection || !rpcConnection) {
    await killTree()
    throw new Error(
      `Legacy v0.7.1 executor failed to accept IPC at ${endpoint}: ${await readLog()}`
    )
  }
  return {
    pid: child.pid,
    request(method, params, timeoutMs) {
      return rpcConnection.request(method, params, timeoutMs)
    },
    async stop() {
      rpcConnection?.close()
      ownerConnection?.close()
      if (child.exitCode === null) {
        const timedOut = await Promise.race([
          exited.then(() => false),
          new Promise(resolveWait => setTimeout(() => resolveWait(true), 5_000)),
        ])
        if (timedOut || process.platform === 'win32') {
          await killTree()
          await Promise.race([exited, new Promise(resolveWait => setTimeout(resolveWait, 5_000))])
        }
      } else if (process.platform === 'win32') {
        await killTree()
      }
      if (process.platform !== 'win32') {
        await rm(endpoint, { force: true }).catch(() => {})
      }
    },
  }
}

export function createDesktopScenario(options) {
  const {
    electronUserDataDirectory,
    executorHome,
    resultDir,
    workbenchReadyTimeoutMs,
    modelResponseTimeoutMs,
    workspacePath,
  } = options
  const sourceInstaller = process.env.WEWORK_OVERWRITE_SOURCE_INSTALLER
  const targetInstaller = process.env.WEWORK_OVERWRITE_TARGET_INSTALLER
  const installRoot = process.env.WEWORK_OVERWRITE_INSTALL_DIR
  const appExecutable = process.env.WEWORK_E2E_APP_BIN
  assert.ok(sourceInstaller, 'WEWORK_OVERWRITE_SOURCE_INSTALLER is required')
  assert.ok(targetInstaller, 'WEWORK_OVERWRITE_TARGET_INSTALLER is required')
  assert.ok(installRoot, 'WEWORK_OVERWRITE_INSTALL_DIR is required')
  assert.ok(appExecutable, 'WEWORK_E2E_APP_BIN is required')

  let restartDesktopApp
  let runningAppBinary = appExecutable
  let runningAppIdentifier = null
  let capturedAppEnvironment = {}
  let modelRequests = 0
  let heldWalDb = null
  let liveLegacyExecutor = null
  const stageMarkers = new Map([
    ['OVERWRITE_STAGE_1_SOURCE', 'OVERWRITE_STAGE_1_REPLY'],
    ['OVERWRITE_STAGE_2_MIGRATED', 'OVERWRITE_STAGE_2_REPLY'],
    ['OVERWRITE_STAGE_3_FALLBACK', 'OVERWRITE_STAGE_3_REPLY'],
    ['OVERWRITE_STAGE_3B_CONCURRENT', 'OVERWRITE_STAGE_3B_CONCURRENT_REPLY'],
    ['OVERWRITE_STAGE_3B_LATE', 'OVERWRITE_STAGE_3B_LATE_REPLY'],
    ['OVERWRITE_STAGE_4_ROLLBACK', 'OVERWRITE_STAGE_4_REPLY'],
  ])

  const createLocalProject = async (control, projectDir, projectName) => {
    await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.includes('projects-empty-create-button') ||
        snapshot.testIds.includes('runtime-project-sortable-list'),
      'The project section did not settle into an empty or populated state',
      workbenchReadyTimeoutMs
    )
    await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]', {
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('click', '[data-testid="project-create-local-option"]')
    await control.command('waitFor', '[data-testid="device-folder-path-input"]', {
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await waitForFolderPickerInitialized(control)
    await control.command('fill', '[data-testid="device-folder-path-input"]', {
      value: projectDir,
    })
    await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
    await waitForFolderPathReady(control, projectDir)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-device-folder-picker-button"]',
      {
        stableMs: 750,
        timeoutMs: workbenchReadyTimeoutMs,
      }
    )
    await confirmLocalProjectName(control, projectName)
    const startedAt = Date.now()
    while (Date.now() - startedAt < workbenchReadyTimeoutMs) {
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot'))
      if (snapshot.workbench?.currentProject?.name === projectName) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`The created local project did not become active: ${projectName}`)
  }

  const sendProjectConversation = async (control, projectName, prompt, expectedReply) => {
    const projectDir = join(workspacePath, projectName)
    await mkdir(projectDir, { recursive: true })
    await control.command('click', '[data-testid="new-chat-button"]')
    await createLocalProject(control, projectDir, projectName)
    await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
    await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: expectedReply,
      timeoutMs: modelResponseTimeoutMs,
    })
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    const address = snapshot.pane?.currentRuntimeTask
    const taskId = address?.taskId
    assert.ok(taskId, `Expected created local taskId for ${projectName}`)
    return { taskId, address }
  }

  const assertTaskHistoryReadable = async (control, address, expectedPrompt, expectedReply) => {
    const taskResponse = await requestExecutor(
      control,
      'runtime.tasks.get',
      { address },
      workbenchReadyTimeoutMs
    )
    assert.ok(
      JSON.stringify(taskResponse).includes(expectedPrompt),
      `Expected runtime.tasks.get for ${address.taskId} to include historical prompt`
    )
    const transcriptResponse = await requestExecutor(
      control,
      'runtime.tasks.transcript',
      { address, refresh: true },
      workbenchReadyTimeoutMs
    )
    const transcriptJson = JSON.stringify(transcriptResponse)
    assert.ok(
      transcriptJson.includes(expectedPrompt),
      `Expected runtime.tasks.transcript for ${address.taskId} to include historical prompt`
    )
    assert.ok(
      transcriptJson.includes(expectedReply),
      `Expected runtime.tasks.transcript for ${address.taskId} to include historical reply`
    )
  }

  return {
    usesReleasePackageRuntimeAssets: true,
    appEnvironment: { WEWORK_E2E_BACKGROUND_WINDOW: '0' },
    electronLaunchArguments: process.platform === 'darwin' ? ['--use-mock-keychain'] : [],
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    async prepareApp({ appBinary, appEnvironment }) {
      if (appBinary) runningAppBinary = appBinary
      runningAppIdentifier = appEnvironment.WEWORK_APP_IDENTIFIER ?? null
      for (const key of [
        'WEWORK_EXECUTOR_PATH',
        'WEWORK_EXECUTOR_SIDECAR',
        'CODEX_BINARY_PATH',
        'CODEX_BIN',
        'DWS_BINARY_PATH',
      ]) {
        delete appEnvironment[key]
      }
      capturedAppEnvironment = { ...appEnvironment }
      await mkdir(electronUserDataDirectory, { recursive: true })
      await writeFile(
        join(electronUserDataDirectory, 'renderer-local-storage.json'),
        JSON.stringify({
          version: 1,
          entries: { 'wework:autoDownloadUpdates': 'false', 'wework:updateChannel': 'stable' },
        })
      )
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const raw = JSON.stringify(body)
      for (const [marker, reply] of stageMarkers.entries()) {
        if (!raw.includes(marker)) continue
        modelRequests += 1
        const id = `overwrite-model-${modelRequests}`
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          createSse([responseCreated(id), assistantMessage(`${reply}`), responseCompleted(id)])
        )
        return true
      }
      return false
    },
    async verify(control) {
      assert.ok(restartDesktopApp, 'restartDesktopApp is required')
      const installedVersion = async () =>
        JSON.parse(await control.command('getInstalledAppVersion', 'body')).version
      const listTaskIds = async () =>
        flattenRuntimeTaskIds(
          await requestExecutor(control, 'runtime.tasks.list', {}, workbenchReadyTimeoutMs)
        )

      const stage1Backup = join(resultDir, 'stage1-unmigrated-home')
      const stage2Backup = join(resultDir, 'stage2-migrated-home')
      const evidence = {
        platform: process.platform,
        arch: process.arch,
        sourceInstaller: {
          path: sourceInstaller,
          sha256: await sha256File(sourceInstaller),
        },
        targetInstaller: {
          path: targetInstaller,
          sha256: await sha256File(targetInstaller),
        },
        stages: {},
      }

      try {
        // Stage 1: Real historical schema-2 v0.7.1 creates a local project conversation in runtime-work/index.json.
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        const sourceVersion = await installedVersion()
        assert.equal(sourceVersion, '0.7.1', 'Stage 1 must run real immutable v0.7.1 package')
        const stage1Catalog = await requestExecutor(
          control,
          'runtime.runner.catalog',
          {},
          workbenchReadyTimeoutMs
        )
        const stage1DefaultCodexModel = stage1Catalog.models?.find(
          entry => entry.runtime === 'codex' && entry.is_default
        )
        const stage1Task = await sendProjectConversation(
          control,
          'overwrite-stage1-source',
          'OVERWRITE_STAGE_1_SOURCE',
          'OVERWRITE_STAGE_1_REPLY'
        )
        const stage1TaskId = stage1Task.taskId
        const legacyIndexPath = join(executorHome, 'runtime-work', 'index.json')
        let legacyIndexBefore = await readFile(legacyIndexPath, 'utf8')
        assert.ok(
          legacyIndexBefore.includes(stage1TaskId),
          'Stage 1 task must be persisted to legacy runtime-work/index.json'
        )
        assert.equal(
          hasSqliteMigrationMarker(executorHome),
          false,
          'Schema-2 v0.7.1 must not mark runtime_work_import'
        )
        evidence.stages.stage1Source = {
          version: sourceVersion,
          taskId: stage1TaskId,
          sqliteMigrated: false,
        }
        console.log(
          '[overwrite-upgrade-e2e] Stage 1 passed',
          JSON.stringify(evidence.stages.stage1Source)
        )

        // Stage 2: Overwrite install with PR #5581 installer (bypassing release-after-stop) -> startup migration.
        const macosAppBundle =
          process.platform === 'darwin' ? resolve(runningAppBinary, '..', '..', '..') : installRoot
        const resourcesDir =
          process.platform === 'darwin'
            ? join(macosAppBundle, 'Contents', 'Resources')
            : join(installRoot, 'resources')
        const codexTarget =
          process.platform === 'win32'
            ? 'x86_64-pc-windows-msvc'
            : process.arch === 'arm64'
              ? 'aarch64-apple-darwin'
              : 'x86_64-apple-darwin'
        const bundledCodexPath = join(
          resourcesDir,
          'codex',
          'vendor',
          codexTarget,
          'bin',
          process.platform === 'win32' ? 'codex.exe' : 'codex'
        )
        const legacyBinBackupDir = join(resultDir, 'legacy-v071-bin')
        const legacySourceBinDir = join(resourcesDir, 'bin')
        const legacyExecutorBinaryPath = join(
          legacyBinBackupDir,
          process.platform === 'win32' ? 'wegent-executor.exe' : 'wegent-executor'
        )
        await control.command('quitApp', 'body')
        await restartDesktopApp({
          afterStop: async () => {
            legacyIndexBefore = await readFile(legacyIndexPath, 'utf8')
            await backupStorageState(executorHome, stage1Backup)
            await copyDirectoryWithRetry(legacySourceBinDir, legacyBinBackupDir)
            if (process.platform !== 'win32') {
              await chmod(legacyExecutorBinaryPath, 0o755).catch(() => {})
            }
            await overwriteInstall(
              targetInstaller,
              macosAppBundle,
              runningAppIdentifier,
              runningAppBinary
            )
          },
        })
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        const targetVersion = await installedVersion()
        assert.notEqual(targetVersion, '0.7.1', 'Stage 2 must run the overwritten target package')
        assert.equal(
          hasSqliteMigrationMarker(executorHome),
          true,
          'Overwrite install startup must migrate legacy index into data/tasks.sqlite'
        )
        assert.equal(
          await readFile(legacyIndexPath, 'utf8'),
          legacyIndexBefore,
          'Startup migration must preserve runtime-work/index.json intact for rollback'
        )
        assert.ok(
          readSqliteTaskIds(executorHome).includes(stage1TaskId),
          'Migrated SQLite database must contain the historical v0.7.1 task'
        )
        const stage2Listed = await listTaskIds()
        assert.ok(
          stage2Listed.includes(stage1TaskId),
          'Historical v0.7.1 task must be readable via runtime.tasks.list after overwrite upgrade'
        )
        await assertTaskHistoryReadable(
          control,
          stage1Task.address,
          'OVERWRITE_STAGE_1_SOURCE',
          'OVERWRITE_STAGE_1_REPLY'
        )
        const { taskId: stage2TaskId } = await sendProjectConversation(
          control,
          'overwrite-stage2-migrated',
          'OVERWRITE_STAGE_2_MIGRATED',
          'OVERWRITE_STAGE_2_REPLY'
        )
        assert.ok(
          readSqliteTaskIds(executorHome).includes(stage2TaskId),
          'New project conversation after overwrite upgrade must persist to SQLite'
        )
        evidence.stages.stage2OverwriteMigrated = {
          version: targetVersion,
          historicalTaskReadable: true,
          newProjectTaskId: stage2TaskId,
          sqliteMigrated: true,
          legacyIndexPreserved: true,
        }
        console.log(
          '[overwrite-upgrade-e2e] Stage 2 passed',
          JSON.stringify(evidence.stages.stage2OverwriteMigrated)
        )

        // Stage 3: Simulate migration failure (live WAL writer holding data/tasks.sqlite) -> usable app + legacy fallback.
        await control.command('quitApp', 'body')
        await restartDesktopApp({
          afterStop: async () => {
            await backupStorageState(executorHome, stage2Backup)
            await restoreStorageState(stage1Backup, executorHome)
            await mkdir(join(executorHome, 'data'), { recursive: true })
            const dbPath = join(executorHome, 'data', 'tasks.sqlite')
            heldWalDb = new DatabaseSync(dbPath, { timeout: 5_000 })
            heldWalDb.exec('PRAGMA journal_mode = WAL;')
            heldWalDb.prepare('SELECT count(*) FROM sqlite_schema').get()
          },
        })
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(
          hasSqliteMigrationMarker(executorHome),
          false,
          'Active WAL writer must prevent startup SQLite migration'
        )
        const stage3Listed = await listTaskIds()
        assert.ok(
          stage3Listed.includes(stage1TaskId),
          'Historical v0.7.1 task must remain readable when migration is blocked/fails'
        )
        await assertTaskHistoryReadable(
          control,
          stage1Task.address,
          'OVERWRITE_STAGE_1_SOURCE',
          'OVERWRITE_STAGE_1_REPLY'
        )
        const { taskId: stage3TaskId } = await sendProjectConversation(
          control,
          'overwrite-stage3-fallback',
          'OVERWRITE_STAGE_3_FALLBACK',
          'OVERWRITE_STAGE_3_REPLY'
        )
        assert.ok(
          (await readFile(legacyIndexPath, 'utf8')).includes(stage3TaskId),
          'New project conversation during migration failure must succeed via legacy fallback'
        )
        heldWalDb?.close()
        heldWalDb = null
        evidence.stages.stage3MigrationBlockedFallback = {
          version: targetVersion,
          appOpenedWithoutStall: true,
          sqliteMigrated: false,
          historicalTaskReadable: true,
          newProjectTaskId: stage3TaskId,
        }
        console.log(
          '[overwrite-upgrade-e2e] Stage 3 passed',
          JSON.stringify(evidence.stages.stage3MigrationBlockedFallback)
        )

        // Stage 3B: Real live legacy v0.7.1 Executor concurrently writing to the same Home
        // while target package starts -> migration must defer, zero concurrent writes lost,
        // and idle restart must migrate all tasks (stage 1 + concurrent + late) into SQLite.
        const stage3bWorkspaceDir = stage1Task.address.workspacePath
        const legacyConcurrentTaskId = `legacy-v071-concurrent-${Date.now()}`
        const legacyLateTaskId = `legacy-v071-late-${Date.now()}`
        const runLegacyTask = async (executor, taskId, marker) => {
          const catalog = await executor.request('runtime.runner.catalog', {}, 30_000)
          const model =
            catalog.models?.find(entry => entry.runtime === 'codex' && entry.is_default) ??
            stage1DefaultCodexModel
          assert.ok(
            model,
            `Live legacy v0.7.1 executor must advertise default Codex model (catalog=${JSON.stringify(catalog)})`
          )
          const created = await executor.request(
            'runtime.tasks.create',
            {
              taskId,
              title: marker,
              workspacePath: stage3bWorkspaceDir,
              runtime: 'codex',
              message: marker,
              executionRequest: {
                task_id: taskId,
                subtask_id: `${taskId}-initial`,
                user_id: 9001,
                prompt: marker,
                new_session: true,
                bot: [{ shell_type: 'Codex', name: marker }],
                model_config: {
                  model_id: model.local_model_id,
                  model_provider: model.provider,
                  runtime_config: { codex: { use_user_config: true, configured: true } },
                },
              },
            },
            30_000
          )
          assert.equal(created.accepted, true, `Legacy v0.7.1 task ${taskId} must be accepted`)
          const waitUntil = Date.now() + modelResponseTimeoutMs
          while (Date.now() < waitUntil) {
            const state = await executor.request('runtime.tasks.get', { taskId }, 15_000)
            const status = state?.task?.status ?? state?.status
            if (status === 'done' || status === 'completed') break
            assert.notEqual(status, 'failed', `Legacy v0.7.1 task ${taskId} failed`)
            await new Promise(resolveDelay => setTimeout(resolveDelay, 250))
          }
          const persisted = await readFile(legacyIndexPath, 'utf8')
          assert.ok(
            persisted.includes(taskId),
            `Live legacy v0.7.1 executor must persist ${taskId} to runtime-work/index.json`
          )
        }

        await control.command('quitApp', 'body')
        await restartDesktopApp({
          afterStop: async () => {
            await restoreStorageState(stage1Backup, executorHome)
            console.log('[overwrite-upgrade-e2e] Stage 3B starting live legacy v0.7.1 executor')
            liveLegacyExecutor = await startLegacyV071Executor({
              binaryPath: legacyExecutorBinaryPath,
              codexBinaryPath: bundledCodexPath,
              executorHome,
              logPath: join(resultDir, 'legacy-v071-executor.log'),
              baseEnvironment: capturedAppEnvironment,
            })
            console.log(
              '[overwrite-upgrade-e2e] Stage 3B legacy v0.7.1 executor ready',
              liveLegacyExecutor.pid
            )
            await runLegacyTask(
              liveLegacyExecutor,
              legacyConcurrentTaskId,
              'OVERWRITE_STAGE_3B_CONCURRENT'
            )
            console.log(
              '[overwrite-upgrade-e2e] Stage 3B legacy concurrent task completed',
              legacyConcurrentTaskId
            )
          },
        })
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(
          hasSqliteMigrationMarker(executorHome),
          false,
          'Live legacy v0.7.1 executor sharing Home must prevent premature SQLite migration'
        )
        console.log(
          '[overwrite-upgrade-e2e] Stage 3B target opened while legacy alive (migration blocked)'
        )
        const stage3bDuringListed = await listTaskIds()
        assert.ok(
          stage3bDuringListed.includes(stage1TaskId) &&
            stage3bDuringListed.includes(legacyConcurrentTaskId),
          'Target package must read both Stage 1 and concurrent v0.7.1 tasks while legacy executor is live'
        )
        await runLegacyTask(liveLegacyExecutor, legacyLateTaskId, 'OVERWRITE_STAGE_3B_LATE')
        console.log('[overwrite-upgrade-e2e] Stage 3B legacy late task completed', legacyLateTaskId)
        await control.command('quitApp', 'body')
        await restartDesktopApp({
          afterStop: async () => {
            console.log('[overwrite-upgrade-e2e] Stage 3B stopping live legacy v0.7.1 executor')
            await liveLegacyExecutor?.stop()
            liveLegacyExecutor = null
            console.log('[overwrite-upgrade-e2e] Stage 3B legacy v0.7.1 executor stopped')
          },
        })
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(
          hasSqliteMigrationMarker(executorHome),
          true,
          'Target package must migrate to SQLite once the live legacy v0.7.1 executor exits'
        )
        const stage3bSqliteIds = readSqliteTaskIds(executorHome)
        assert.ok(
          stage3bSqliteIds.includes(stage1TaskId) &&
            stage3bSqliteIds.includes(legacyConcurrentTaskId) &&
            stage3bSqliteIds.includes(legacyLateTaskId),
          `Migrated SQLite must include Stage 1 + concurrent + late v0.7.1 tasks (found: ${stage3bSqliteIds.join(', ')})`
        )
        const stage3bAfterListed = await listTaskIds()
        assert.ok(
          stage3bAfterListed.includes(stage1TaskId) &&
            stage3bAfterListed.includes(legacyConcurrentTaskId) &&
            stage3bAfterListed.includes(legacyLateTaskId),
          'Target package runtime.tasks.list must include all tasks after legacy executor exits and migrates'
        )
        const lateTranscript = await requestExecutor(
          control,
          'runtime.tasks.transcript',
          { taskId: legacyLateTaskId, refresh: true },
          workbenchReadyTimeoutMs
        )
        assert.ok(
          JSON.stringify(lateTranscript).includes('OVERWRITE_STAGE_3B_LATE_REPLY'),
          'Late message written by live legacy v0.7.1 executor must be readable from migrated SQLite'
        )
        evidence.stages.stage3bLiveLegacyExecutorConcurrent = {
          version: targetVersion,
          blockedWhileLegacyAlive: true,
          legacyConcurrentTaskId,
          legacyLateTaskId,
          migratedAfterLegacyExit: true,
          allTasksPreservedInSqlite: true,
        }
        console.log(
          '[overwrite-upgrade-e2e] Stage 3B passed',
          JSON.stringify(evidence.stages.stage3bLiveLegacyExecutorConcurrent)
        )

        // Stage 4: Rollback overwrite install back to real v0.7.1 against post-migration Home -> data still usable.
        await control.command('quitApp', 'body')
        await restartDesktopApp({
          afterStop: async () => {
            await restoreStorageState(stage2Backup, executorHome)
            await overwriteInstall(
              sourceInstaller,
              macosAppBundle,
              runningAppIdentifier,
              runningAppBinary
            )
          },
        })
        await control.command('waitFor', '[data-testid="new-chat-button"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        const rollbackVersion = await installedVersion()
        assert.equal(rollbackVersion, '0.7.1', 'Stage 4 must run rolled-back real v0.7.1 package')
        const stage4Listed = await listTaskIds()
        assert.ok(
          stage4Listed.includes(stage1TaskId),
          'Rolled-back v0.7.1 must read preserved historical task from runtime-work/index.json'
        )
        await assertTaskHistoryReadable(
          control,
          stage1Task.address,
          'OVERWRITE_STAGE_1_SOURCE',
          'OVERWRITE_STAGE_1_REPLY'
        )
        const { taskId: stage4TaskId } = await sendProjectConversation(
          control,
          'overwrite-stage4-rollback',
          'OVERWRITE_STAGE_4_ROLLBACK',
          'OVERWRITE_STAGE_4_REPLY'
        )
        evidence.stages.stage4Rollback = {
          version: rollbackVersion,
          historicalTaskReadable: true,
          newProjectTaskId: stage4TaskId,
        }

        await writeFile(
          join(resultDir, 'overwrite-upgrade-verification-result.json'),
          `${JSON.stringify(evidence, null, 2)}\n`
        )
        console.log('[overwrite-upgrade-e2e] PASSED', JSON.stringify(evidence))
      } finally {
        try {
          await liveLegacyExecutor?.stop()
        } catch {
          /* Ignore stop errors during cleanup. */
        }
        liveLegacyExecutor = null
        try {
          heldWalDb?.close()
        } catch {
          /* Ignore close errors during cleanup. */
        }
        heldWalDb = null
      }
    },
  }
}
