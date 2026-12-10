import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { symlinkSync } from 'node:fs'
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

async function createDanglingJunction(linkPath, missingTargetPath) {
  await mkdir(missingTargetPath, { recursive: true })
  await rm(linkPath, { recursive: true, force: true })
  await symlink(missingTargetPath, linkPath, 'junction')
  await rm(missingTargetPath, { recursive: true, force: true })
}

async function inspectLinkTypePs(linkPath) {
  const dir = dirname(linkPath)
  const name = linkPath.slice(dir.length + 1)
  const b64 = s => Buffer.from(s, 'utf8').toString('base64')
  const ps = [
    '$utf8 = [System.Text.Encoding]::UTF8',
    `[Console]::OutputEncoding = $utf8`,
    `$d = $utf8.GetString([Convert]::FromBase64String('${b64(dir)}'))`,
    `$n = $utf8.GetString([Convert]::FromBase64String('${b64(name)}'))`,
    `$e = Get-ChildItem -LiteralPath $d -Filter $n -Force -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `if (-not $e) { Write-Output 'MISSING' } else { Write-Output ($e.LinkType + '|' + ($e.Target -join ',')) }`,
  ].join('\n')
  const { stdout } = await execFileAsync(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', windowsHide: true }
  )
  const [linkType, ...rest] = stdout.trim().split('|')
  return { linkType: linkType || '', target: rest.join('|') }
}

async function setupFixtures(workDir) {
  const externalRuntime = join(workDir, 'external-runtime', 'node_modules')
  const fixtureSource = join(workDir, 'fixture-source')
  const benchBase = join(workDir, 'bench-base')
  const benchNoLinks = join(workDir, 'bench-no-links')

  await rm(workDir, { recursive: true, force: true })
  await mkdir(externalRuntime, { recursive: true })
  await mkdir(fixtureSource, { recursive: true })
  await mkdir(benchBase, { recursive: true })
  await mkdir(benchNoLinks, { recursive: true })

  // External managed runtime dependencies (matching core-dsh-runtime.ts junctions)
  for (const pkg of ['ajv', 'ajv-formats', 'semver']) {
    const pkgDir = join(externalRuntime, pkg)
    await mkdir(pkgDir, { recursive: true })
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0' }))
    await writeFile(join(pkgDir, 'index.js'), `module.exports = '${pkg}'\n`)
  }

  // Build fixtureSource with all real Windows link topologies
  await writeFile(
    join(fixtureSource, 'package.json'),
    JSON.stringify({ name: 'wework-core', version: '0.6.5', dependencies: {} }, null, 2)
  )
  await writeFile(
    join(fixtureSource, '.wework-core-plugins.json'),
    JSON.stringify({ version: 1, order: [], disabled: [] })
  )
  const runtimeDepsDir = join(
    fixtureSource,
    'node_modules',
    '@wegent',
    'dsh-plugin-runtime',
    'node_modules'
  )
  await mkdir(runtimeDepsDir, { recursive: true })
  for (const pkg of ['ajv', 'ajv-formats', 'semver']) {
    await symlink(join(externalRuntime, pkg), join(runtimeDepsDir, pkg), 'junction')
  }

  // Native dangling NTFS junctions (no trailing separator), ASCII + Unicode Chinese
  await createDanglingJunction(
    join(fixtureSource, 'dangling-junction'),
    join(workDir, 'deleted-target-ascii')
  )
  await createDanglingJunction(
    join(fixtureSource, '中文悬空联接'),
    join(workDir, 'deleted-target-chinese')
  )

  // Real relative directory symlinks + duplicate aliases + 6-layer acyclic DAG (created as admin)
  const realDir = join(fixtureSource, 'real-dir')
  await mkdir(realDir, { recursive: true })
  await writeFile(join(realDir, 'data.txt'), 'inside-real-dir')
  await symlink('real-dir', join(fixtureSource, 'rel-alias-a'), 'dir')
  await symlink('real-dir', join(fixtureSource, 'rel-alias-b'), 'dir')

  const dagRoot = join(fixtureSource, 'dag')
  await mkdir(join(dagRoot, 'layer-0'), { recursive: true })
  await writeFile(join(dagRoot, 'layer-0', 'leaf.txt'), 'dag-leaf-ok')
  for (let i = 1; i <= 6; i++) {
    await symlink(`layer-${i - 1}`, join(dagRoot, `layer-${i}`), 'dir')
  }

  // Dangling relative directory symlink
  await symlink('missing-rel-dir', join(fixtureSource, 'dangling-rel-dir'), 'dir')

  // Live file symlink
  await writeFile(join(fixtureSource, 'live-file.txt'), 'live-file-payload')
  await symlink('live-file.txt', join(fixtureSource, 'live-file-link.txt'), 'file')

  // Realistic regular file tree (300 files across subdirectories)
  for (let d = 0; d < 10; d++) {
    const sub = join(fixtureSource, 'bulk', `dir-${d}`)
    await mkdir(sub, { recursive: true })
    for (let f = 0; f < 30; f++) {
      await writeFile(join(sub, `file-${f}.txt`), `payload-${d}-${f}\n`)
    }
  }

  // Build benchBase simulating a realistic wework-core profile (~600 files + 3 live DSH junctions)
  await writeFile(
    join(benchBase, 'package.json'),
    JSON.stringify({ name: 'wework-core', version: '0.6.5', dependencies: {} }, null, 2)
  )
  const benchDeps = join(
    benchBase,
    'node_modules',
    '@wegent',
    'dsh-plugin-runtime',
    'node_modules'
  )
  await mkdir(benchDeps, { recursive: true })
  for (const pkg of ['ajv', 'ajv-formats', 'semver']) {
    await symlink(join(externalRuntime, pkg), join(benchDeps, pkg), 'junction')
  }
  for (let d = 0; d < 20; d++) {
    const sub = join(benchBase, 'plugins', `pkg-${d}`)
    const noLinkSub = join(benchNoLinks, 'plugins', `pkg-${d}`)
    await mkdir(sub, { recursive: true })
    await mkdir(noLinkSub, { recursive: true })
    for (let f = 0; f < 30; f++) {
      const content = `export const v = ${d * 100 + f}\n`.repeat(16)
      await writeFile(join(sub, `mod-${f}.js`), content)
      await writeFile(join(noLinkSub, `mod-${f}.js`), content)
    }
  }

  console.log(`[setup] Fixtures created under ${workDir}`)
}

async function runAsStandardUser(workDir, pairJsonPath, reportJsonPath) {
  assert.equal(process.platform, 'win32', 'Must run on Windows')

  // 1. Prove genuinely unprivileged Windows standard user account
  const { stdout: whoamiOut } = await execFileAsync('whoami', [], { encoding: 'utf8' })
  const { stdout: groupsOut } = await execFileAsync('whoami', ['/groups'], { encoding: 'utf8' })
  const { stdout: privOut } = await execFileAsync('whoami', ['/priv'], { encoding: 'utf8' })
  const user = whoamiOut.trim()
  const hasAdminsGroup = groupsOut.includes('S-1-5-32-544')
  const hasSymlinkPriv = privOut.includes('SeCreateSymbolicLinkPrivilege')
  console.log(`[std-user] Running as: ${user}`)
  console.log(`[std-user] Administrators SID present: ${hasAdminsGroup}`)
  console.log(`[std-user] SeCreateSymbolicLinkPrivilege present: ${hasSymlinkPriv}`)
  assert.equal(hasAdminsGroup, false, 'Expected standard user without Administrators group')
  assert.equal(hasSymlinkPriv, false, 'Expected standard user without SeCreateSymbolicLinkPrivilege')

  // 2. Prove bare fs.symlink('dir') and Node fs.cp both fail with EPERM under this account
  const epermProbeDir = join(workDir, 'eperm-probe')
  await mkdir(join(epermProbeDir, 'target'), { recursive: true })
  let symlinkErrCode = null
  try {
    symlinkSync(join(epermProbeDir, 'target'), join(epermProbeDir, 'link'), 'dir')
  } catch (error) {
    symlinkErrCode = error?.code
  }
  assert.equal(symlinkErrCode, 'EPERM', `Expected EPERM on bare dir symlink, got ${symlinkErrCode}`)

  let fsCpErrCode = null
  let fsCpErrMessage = ''
  try {
    await cp(join(workDir, 'fixture-source'), join(workDir, 'fscp-should-fail'), {
      recursive: true,
      verbatimSymlinks: true,
    })
  } catch (error) {
    fsCpErrCode = error?.code || (error?.errno === -4048 ? 'EPERM' : '')
    fsCpErrMessage = String(error?.message || '')
  }
  assert.ok(
    fsCpErrCode === 'EPERM' || fsCpErrMessage.includes('EPERM'),
    `Expected EPERM on Node fs.promises.cp, got code=${fsCpErrCode} message=${fsCpErrMessage}`
  )
  console.log(
    `[std-user] Reproduced production EPERM: symlink=${symlinkErrCode}, fs.promises.cp=${fsCpErrCode || fsCpErrMessage}`
  )

  // 3. Load actual packaged 0.6.6 runtime modules from app.asar
  const pair = JSON.parse(await readFile(pairJsonPath, 'utf8'))
  const targetResources = join(dirname(pair.to.executable), 'resources')
  const physicalMod = await import(
    pathToFileURL(join(targetResources, 'app.asar', 'dist', 'runtime', 'physical-release-files.js'))
      .href
  )
  const profileMod = await import(
    pathToFileURL(join(targetResources, 'app.asar', 'dist', 'runtime', 'release-profile.js')).href
  )
  const storeMod = await import(
    pathToFileURL(join(targetResources, 'app.asar', 'dist', 'runtime', 'release-store.js')).href
  )
  const installMod = await import(
    pathToFileURL(
      join(targetResources, 'app.asar', 'dist', 'runtime', 'windows-release-installation.js')
    ).href
  )
  const { copyPhysicalRelease } = physicalMod
  const { cloneReleaseProfile, currentCoreProfile, retainReleaseProfile, selectReleaseProfile } =
    profileMod
  const { ReleaseStore } = storeMod
  const { prepareWindowsInstallationProfile, windowsInstallationId } = installMod

  // 4. Exercise staging -> finalDestination rename with all edge cases under standard user
  const fixtureSource = join(workDir, 'fixture-source')
  const staging = join(workDir, 'profile.staging')
  const finalProfile = join(workDir, 'profile')
  const startedStaging = performance.now()
  await cloneReleaseProfile(fixtureSource, staging, { finalDestination: finalProfile })
  await rename(staging, finalProfile)
  const stagingElapsedMs = Math.round(performance.now() - startedStaging)
  console.log(`[std-user] cloneReleaseProfile + rename succeeded in ${stagingElapsedMs} ms`)

  // Verify external NTFS junctions (ajv, ajv-formats, semver)
  for (const pkg of ['ajv', 'ajv-formats', 'semver']) {
    const depPath = join(
      finalProfile,
      'node_modules',
      '@wegent',
      'dsh-plugin-runtime',
      'node_modules',
      pkg
    )
    const info = await inspectLinkTypePs(depPath)
    assert.equal(info.linkType, 'Junction', `Expected ${pkg} to remain Junction, got ${info.linkType}`)
    const pkgJson = JSON.parse(await readFile(join(depPath, 'package.json'), 'utf8'))
    assert.equal(pkgJson.name, pkg)
  }

  // Verify native dangling NTFS junctions (ASCII + Chinese Unicode) preserved as Junction
  for (const linkName of ['dangling-junction', '中文悬空联接']) {
    const linkPath = join(finalProfile, linkName)
    const stat = await lstat(linkPath)
    assert.ok(stat.isSymbolicLink(), `Expected ${linkName} to be a reparse link`)
    const info = await inspectLinkTypePs(linkPath)
    assert.equal(
      info.linkType,
      'Junction',
      `Expected dangling ${linkName} to remain Junction, got ${info.linkType}`
    )
  }

  // Verify relative aliases + 6-layer DAG remain readable after staging -> finalProfile rename
  assert.equal(
    await readFile(join(finalProfile, 'rel-alias-a', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(finalProfile, 'rel-alias-b', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(finalProfile, 'dag', 'layer-6', 'leaf.txt'), 'utf8'),
    'dag-leaf-ok'
  )
  const aliasTarget = await readlink(join(finalProfile, 'rel-alias-a'))
  assert.ok(
    !aliasTarget.includes('profile.staging'),
    `Relative alias must not point to profile.staging: ${aliasTarget}`
  )
  assert.ok(
    aliasTarget.toLowerCase().includes(finalProfile.toLowerCase()),
    `Relative alias must anchor to finalDestination: ${aliasTarget}`
  )

  // Verify dangling relative dir symlink converted to Junction anchored to finalProfile
  const danglingRelInfo = await inspectLinkTypePs(join(finalProfile, 'dangling-rel-dir'))
  assert.equal(danglingRelInfo.linkType, 'Junction')

  // Verify live file symlink fell back to copied file
  assert.equal(
    await readFile(join(finalProfile, 'live-file-link.txt'), 'utf8'),
    'live-file-payload'
  )

  // 4b. Consecutive upgrade (v2 -> v3.staging -> v3) + prune intermediate v2 slot!
  //     Mutate v2 data, copy via a live pointer junction (matching wework-core -> slots/v2/profile),
  //     rename v3.staging -> v3, then DELETE v2 completely and verify every link in v3 stays valid.
  await writeFile(join(finalProfile, 'real-dir', 'data.txt'), 'v2-mutated-data')
  const livePointerV2 = join(workDir, 'wework-core-live-v2')
  await symlink(finalProfile, livePointerV2, 'junction')
  const stagingV3 = join(workDir, 'profile-v3.staging')
  const finalProfileV3 = join(workDir, 'profile-v3')
  const startedConsecutive = performance.now()
  await cloneReleaseProfile(livePointerV2, stagingV3, { finalDestination: finalProfileV3 })
  await rename(stagingV3, finalProfileV3)
  const consecutiveElapsedMs = Math.round(performance.now() - startedConsecutive)

  // Prune intermediate v2 slot and live pointer (simulating old release slot cleanup).
  await rm(livePointerV2, { recursive: true, force: true })
  await rm(finalProfile, { recursive: true, force: true })

  // Every internal link in v3 must resolve inside v3 (NOT deleted v2, NOT v3.staging).
  assert.equal(
    await readFile(join(finalProfileV3, 'rel-alias-a', 'data.txt'), 'utf8'),
    'v2-mutated-data'
  )
  assert.equal(
    await readFile(join(finalProfileV3, 'rel-alias-b', 'data.txt'), 'utf8'),
    'v2-mutated-data'
  )
  assert.equal(
    await readFile(join(finalProfileV3, 'dag', 'layer-6', 'leaf.txt'), 'utf8'),
    'dag-leaf-ok'
  )
  const v3AliasTarget = await readlink(join(finalProfileV3, 'rel-alias-a'))
  assert.ok(
    !v3AliasTarget.toLowerCase().includes(finalProfile.toLowerCase() + '\\'),
    `v3 alias must not reference pruned v2 slot: ${v3AliasTarget}`
  )
  assert.ok(
    v3AliasTarget.toLowerCase().includes(finalProfileV3.toLowerCase()),
    `v3 alias must anchor to v3 finalDestination: ${v3AliasTarget}`
  )
  // Dangling internal junction must relocate from v2 to v3
  const v3DanglingRelTarget = await readlink(join(finalProfileV3, 'dangling-rel-dir'))
  assert.ok(
    v3DanglingRelTarget.toLowerCase().includes(finalProfileV3.toLowerCase()),
    `v3 dangling internal junction must relocate to v3: ${v3DanglingRelTarget}`
  )
  // External junctions and external dangling junctions must still resolve/stay Junction
  for (const pkg of ['ajv', 'ajv-formats', 'semver']) {
    const depPath = join(
      finalProfileV3,
      'node_modules',
      '@wegent',
      'dsh-plugin-runtime',
      'node_modules',
      pkg
    )
    const info = await inspectLinkTypePs(depPath)
    assert.equal(info.linkType, 'Junction')
    const pkgJson = JSON.parse(await readFile(join(depPath, 'package.json'), 'utf8'))
    assert.equal(pkgJson.name, pkg)
  }
  for (const linkName of ['dangling-junction', '中文悬空联接']) {
    const info = await inspectLinkTypePs(join(finalProfileV3, linkName))
    assert.equal(info.linkType, 'Junction')
  }
  console.log(
    `[std-user] Consecutive upgrade v1->v2->v3 + intermediate slot prune PASSED in ${consecutiveElapsedMs} ms`
  )

  // 4c. Installer takeover -> online upgrade (retainReleaseProfile -> retained-profile-*) -> rollback
  //     Uses the real packaged prepareWindowsInstallationProfile, cloneReleaseProfile,
  //     retainReleaseProfile, and selectReleaseProfile under unprivileged weworkstd.
  const takeoverDataDir = join(workDir, 'takeover-data')
  const takeoverStore = new ReleaseStore(join(takeoverDataDir, 'releases'))
  const initialLive = currentCoreProfile(takeoverDataDir)
  await mkdir(dirname(initialLive), { recursive: true })
  await symlink(fixtureSource, initialLive, 'junction')
  const v1Release = {
    schemaVersion: 1,
    id: 'release-0.6.5',
    version: '0.6.5',
    executable: pair.from.executable,
    resources: join(dirname(pair.from.executable), 'resources'),
    runtimeRoot: join(takeoverDataDir, 'managed-runtimes', 'dsh'),
    profileRoot: fixtureSource,
    dataSchema: 1,
    readableDataSchemas: [1],
  }
  await takeoverStore.save(v1Release)
  await writeFile(join(takeoverStore.root, 'active'), v1Release.id)

  const installedId = windowsInstallationId('0.6.6', '134000000000012345')
  await prepareWindowsInstallationProfile(takeoverStore, takeoverDataDir, installedId)
  const installedProfile = join(takeoverStore.slot(installedId), 'profile')
  // Add an absolute junction targeting the logical wework-core entry itself so retainReleaseProfile
  // must relocate logical-entry links too (not only physical-root links).
  await symlink(join(initialLive, 'real-dir'), join(installedProfile, 'logical-alias'), 'junction')
  assert.equal(
    await readFile(join(initialLive, 'rel-alias-a', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(initialLive, 'logical-alias', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(initialLive, 'dag', 'layer-6', 'leaf.txt'), 'utf8'),
    'dag-leaf-ok'
  )

  // Online update out of the installed-* release: clone to online slot, retain installed profile
  // into retained-profile-*, switch live to online slot, mutate it, then roll back.
  const onlineProfile = join(takeoverStore.slot('online-0.6.7'), 'profile')
  await cloneReleaseProfile(initialLive, onlineProfile)
  await writeFile(join(onlineProfile, 'real-dir', 'data.txt'), 'online-0.6.7-data')
  const retainedProfile = join(takeoverStore.slot(installedId), 'retained-profile-e2e')
  const startedRetain = performance.now()
  await retainReleaseProfile(takeoverDataDir, retainedProfile)
  const retainElapsedMs = Math.round(performance.now() - startedRetain)
  await selectReleaseProfile(
    takeoverDataDir,
    onlineProfile,
    join(takeoverStore.root, 'legacy-profile')
  )
  assert.equal(
    await readFile(join(initialLive, 'rel-alias-a', 'data.txt'), 'utf8'),
    'online-0.6.7-data'
  )
  // While online-0.6.7 is active, retained-profile's logical-alias must stay isolated from online-0.6.7.
  assert.equal(
    await readFile(join(retainedProfile, 'logical-alias', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )

  // Roll back to retained-profile-* and delete the online slot.
  await selectReleaseProfile(
    takeoverDataDir,
    retainedProfile,
    join(takeoverStore.root, 'legacy-profile')
  )
  await rm(onlineProfile, { recursive: true, force: true })

  // Every original alias in the rolled-back retained-profile-* must remain readable and anchored there.
  assert.equal(
    await readFile(join(initialLive, 'rel-alias-a', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(initialLive, 'rel-alias-b', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(initialLive, 'logical-alias', 'data.txt'), 'utf8'),
    'inside-real-dir'
  )
  assert.equal(
    await readFile(join(initialLive, 'dag', 'layer-6', 'leaf.txt'), 'utf8'),
    'dag-leaf-ok'
  )
  const retainedLogicalTarget = await readlink(join(retainedProfile, 'logical-alias'))
  assert.ok(
    retainedLogicalTarget.toLowerCase().includes(retainedProfile.toLowerCase()),
    `retained logical-alias must relocate to retained-profile-*: ${retainedLogicalTarget}`
  )
  const retainedAliasTarget = await readlink(join(retainedProfile, 'rel-alias-a'))
  assert.ok(
    !retainedAliasTarget.toLowerCase().includes(installedProfile.toLowerCase() + '\\'),
    `retained alias must not reference pre-rename installed profile: ${retainedAliasTarget}`
  )
  assert.ok(
    retainedAliasTarget.toLowerCase().includes(retainedProfile.toLowerCase()),
    `retained alias must anchor to retained-profile-*: ${retainedAliasTarget}`
  )
  const retainedDanglingRelTarget = await readlink(join(retainedProfile, 'dangling-rel-dir'))
  assert.ok(
    retainedDanglingRelTarget.toLowerCase().includes(retainedProfile.toLowerCase()),
    `retained dangling internal junction must relocate to retained-profile-*: ${retainedDanglingRelTarget}`
  )
  for (const pkg of ['ajv', 'ajv-formats', 'semver']) {
    const depPath = join(
      retainedProfile,
      'node_modules',
      '@wegent',
      'dsh-plugin-runtime',
      'node_modules',
      pkg
    )
    const info = await inspectLinkTypePs(depPath)
    assert.equal(info.linkType, 'Junction')
    const pkgJson = JSON.parse(await readFile(join(depPath, 'package.json'), 'utf8'))
    assert.equal(pkgJson.name, pkg)
  }
  for (const linkName of ['dangling-junction', '中文悬空联接']) {
    const info = await inspectLinkTypePs(join(retainedProfile, linkName))
    assert.equal(info.linkType, 'Junction')
  }
  console.log(
    `[std-user] Installer takeover -> online upgrade -> rollback PASSED (retainReleaseProfile=${retainElapsedMs} ms)`
  )

  // 4d. Simulated mid-swap crash inside a dedicated transaction dir + pending relocation journal
  //     recovery under unprivileged weworkstd, ensuring ordinary suffix-named user files stay untouched.
  const crashDataDir = join(workDir, 'crash-recovery-data')
  const crashProfile = join(crashDataDir, 'releases', 'slots', 'installed-crash', 'retained-profile-crash')
  const preCrashOldRoot = join(crashDataDir, 'releases', 'slots', 'installed-crash', 'profile')
  const txDirName = '.wework-profile-relocation-stduser-tx'
  const txDirPath = join(crashProfile, txDirName)
  await mkdir(join(crashProfile, 'real-dir'), { recursive: true })
  await mkdir(txDirPath, { recursive: true })
  await writeFile(join(crashProfile, 'package.json'), JSON.stringify({ name: 'crash-recovered' }))
  await writeFile(join(crashProfile, 'real-dir', 'data.txt'), 'crash-recovered-data')
  // Un-relocated link still targeting pre-rename root + mid-swap slot inside txDir
  await symlink(join(preCrashOldRoot, 'real-dir'), join(crashProfile, 'pending-alias'), 'junction')
  await writeFile(
    join(txDirPath, 'slot-std.meta'),
    JSON.stringify({ relPath: 'mid-swap-alias' })
  )
  await symlink(join(crashProfile, 'real-dir'), join(txDirPath, 'slot-std.new'), 'junction')
  await symlink(join(preCrashOldRoot, 'real-dir'), join(txDirPath, 'slot-std.old'), 'junction')
  // Ordinary user files matching legacy temp suffixes must never be deleted or renamed.
  const userNewLikeFile = join(crashProfile, 'user-note.wework-relocate-new.tmp')
  const userOldLikeFile = join(crashProfile, 'user-note.wework-relocate-old.tmp')
  await writeFile(userNewLikeFile, 'keep-user-new-like')
  await writeFile(userOldLikeFile, 'keep-user-old-like')
  await writeFile(
    join(crashProfile, '.wework-profile-relocation.json'),
    JSON.stringify({
      version: 2,
      oldRoots: [preCrashOldRoot],
      target: crashProfile,
      txDir: txDirName,
    })
  )
  await selectReleaseProfile(
    crashDataDir,
    crashProfile,
    join(crashDataDir, 'releases', 'legacy-profile')
  )
  const crashLive = currentCoreProfile(crashDataDir)
  assert.equal(
    await readFile(join(crashLive, 'mid-swap-alias', 'data.txt'), 'utf8'),
    'crash-recovered-data'
  )
  assert.equal(
    await readFile(join(crashLive, 'pending-alias', 'data.txt'), 'utf8'),
    'crash-recovered-data'
  )
  assert.equal(await readFile(userNewLikeFile, 'utf8'), 'keep-user-new-like')
  assert.equal(await readFile(userOldLikeFile, 'utf8'), 'keep-user-old-like')
  await assert.rejects(lstat(join(crashProfile, 'user-note')), { code: 'ENOENT' })
  await assert.rejects(lstat(join(crashProfile, '.wework-profile-relocation.json')), {
    code: 'ENOENT',
  })
  await assert.rejects(lstat(txDirPath), { code: 'ENOENT' })
  console.log('[std-user] Mid-swap txDir crash recovery & user-file safety PASSED under standard Windows user')

  // 4e. Installer takeover retry after interruption right after moving wework-core into legacy-profile
  //     (pointer missing, legacy-profile relocation unfinished): retry must relocate legacy-profile
  //     before publishing wework-core -> target so legacy aliases never read target's data.
  const retryDataDir = join(workDir, 'installer-retry-data')
  const retryStore = new ReleaseStore(join(retryDataDir, 'releases'))
  const retryLive = currentCoreProfile(retryDataDir)
  const retrySourceRelease = {
    schemaVersion: 1,
    id: 'release-0.6.5-retry',
    version: '0.6.5',
    executable: pair.from.executable,
    resources: join(dirname(pair.from.executable), 'resources'),
    runtimeRoot: join(retryDataDir, 'managed-runtimes', 'dsh'),
    profileRoot: retryLive,
    dataSchema: 1,
    readableDataSchemas: [1],
  }
  await retryStore.save(retrySourceRelease)
  await writeFile(join(retryStore.root, 'active'), retrySourceRelease.id)
  const retryInstalledId = windowsInstallationId('0.6.6', '134000000000012399')
  const retryTarget = join(retryStore.slot(retryInstalledId), 'profile')
  const retryLegacy = join(retryStore.root, 'legacy-profile')
  await mkdir(join(retryLegacy, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(retryLegacy, 'package.json'), JSON.stringify({ name: 'legacy-interrupted' }))
  await writeFile(join(retryLegacy, 'nested', 'real-dir', 'data.txt'), 'legacy-only-stduser-data')
  await symlink(join(retryLive, 'nested', 'real-dir'), join(retryLegacy, 'nested', 'alias'), 'junction')
  await writeFile(
    join(retryLegacy, '.wework-profile-relocation.json'),
    JSON.stringify({
      version: 2,
      oldRoots: [retryLive],
      target: retryLegacy,
      txDir: '.wework-profile-relocation-retry-stduser',
    })
  )
  await mkdir(join(retryTarget, 'nested', 'real-dir'), { recursive: true })
  await writeFile(join(retryTarget, 'package.json'), JSON.stringify({ name: 'staged-target' }))
  await writeFile(join(retryTarget, 'nested', 'real-dir', 'data.txt'), 'staged-new-stduser-data')
  await writeFile(join(retryStore.slot(retryInstalledId), 'profile-staged'), retrySourceRelease.id)

  await prepareWindowsInstallationProfile(retryStore, retryDataDir, retryInstalledId)
  assert.equal(
    await readFile(join(retryLive, 'nested', 'real-dir', 'data.txt'), 'utf8'),
    'staged-new-stduser-data'
  )
  assert.equal(
    await readFile(join(retryLegacy, 'nested', 'alias', 'data.txt'), 'utf8'),
    'legacy-only-stduser-data'
  )
  await assert.rejects(lstat(join(retryLegacy, '.wework-profile-relocation.json')), {
    code: 'ENOENT',
  })
  console.log('[std-user] Post-move baseline recovery on installer retry PASSED under standard Windows user')
  console.log('[std-user] All functional assertions passed under standard Windows user')

  // 5. Measure exact profile-copy timing:
  //    - 0 links (PowerShell never spawned)
  //    - 3 live junctions + 0, 1, 5, 20, 50 native dangling NTFS junctions
  const benchBase = join(workDir, 'bench-base')
  const benchNoLinks = join(workDir, 'bench-no-links')
  const counts = [0, 1, 5, 20, 50]
  const iterations = 3
  const benchmarks = []

  const noLinkSamples = []
  for (let iter = 0; iter < iterations; iter++) {
    const dst = join(workDir, `bench-dst-nolinks-${iter}`)
    const t0 = performance.now()
    await copyPhysicalRelease(benchNoLinks, dst)
    noLinkSamples.push(Math.round((performance.now() - t0) * 10) / 10)
    await rm(dst, { recursive: true, force: true })
  }
  const noLinkMedian = [...noLinkSamples].sort((a, b) => a - b)[Math.floor(iterations / 2)]
  console.log(
    `[bench] noLinks(0 live, 0 dangling): samplesMs=[${noLinkSamples.join(', ')}] medianMs=${noLinkMedian}`
  )

  for (const count of counts) {
    const src = join(workDir, `bench-src-${count}`)
    await copyPhysicalRelease(benchBase, src)
    for (let i = 0; i < count; i++) {
      await createDanglingJunction(
        join(src, i === 0 ? '中文悬空基准联接' : `dangling-bench-${i}`),
        join(workDir, `bench-deleted-${count}-${i}`)
      )
    }
    const samplesMs = []
    for (let iter = 0; iter < iterations; iter++) {
      const dst = join(workDir, `bench-dst-${count}-${iter}`)
      const t0 = performance.now()
      await copyPhysicalRelease(src, dst)
      const elapsed = Math.round((performance.now() - t0) * 10) / 10
      samplesMs.push(elapsed)
      // Sanity check dangling junctions survived copy
      if (count > 0 && iter === 0) {
        const info = await inspectLinkTypePs(join(dst, '中文悬空基准联接'))
        assert.equal(info.linkType, 'Junction')
      }
      await rm(dst, { recursive: true, force: true })
    }
    const sorted = [...samplesMs].sort((a, b) => a - b)
    const medianMs = sorted[Math.floor(sorted.length / 2)]
    benchmarks.push({ danglingJunctions: count, samplesMs, medianMs })
    console.log(
      `[bench] danglingJunctions=${count}: samplesMs=[${samplesMs.join(', ')}] medianMs=${medianMs}`
    )
  }

  const baseMedian = benchmarks[0].medianMs
  const oneMedian = benchmarks[1].medianMs
  const fiftyMedian = benchmarks[benchmarks.length - 1].medianMs
  const perExtraLinkMs =
    Math.round(((fiftyMedian - oneMedian) / (50 - 1)) * 100) / 100

  const report = {
    user,
    hasAdminsGroup,
    hasSymlinkPriv,
    reproducedEperm: {
      bareDirSymlink: symlinkErrCode,
      nodeFsCp: fsCpErrCode,
    },
    packagedTargetVersion: pair.to.version,
    packagedTargetSha256: pair.to.sha256,
    stagingRenameElapsedMs: stagingElapsedMs,
    consecutiveUpgradeAfterPruneElapsedMs: consecutiveElapsedMs,
    installerTakeoverRetainElapsedMs: retainElapsedMs,
    functionalAssertions: 'PASSED',
    consecutiveUpgradeAfterPruneAssertions: 'PASSED',
    installerTakeoverUpgradeRollbackAssertions: 'PASSED',
    midSwapCrashRecoveryAssertions: 'PASSED',
    postMoveBaselineRetryAssertions: 'PASSED',
    danglingJunctionBenchmarks: benchmarks,
    summary: {
      noLinksMedianMs: noLinkMedian,
      baseline3Live0DanglingMedianMs: baseMedian,
      firstDanglingDeltaVsBaselineMs: Math.round((oneMedian - baseMedian) * 10) / 10,
      fiftyDanglingMedianMs: fiftyMedian,
      incrementalMsPerAdditionalDanglingJunction: perExtraLinkMs,
    },
  }

  await mkdir(dirname(reportJsonPath), { recursive: true })
  await writeFile(reportJsonPath, JSON.stringify(report, null, 2) + '\n')
  console.log('[std-user] Report written:', JSON.stringify(report, null, 2))
}

const [mode, ...args] = process.argv.slice(2)
if (mode === '--setup' && args.length === 1) {
  await setupFixtures(resolve(args[0]))
} else if (mode === '--run' && args.length === 3) {
  await runAsStandardUser(resolve(args[0]), resolve(args[1]), resolve(args[2]))
} else {
  throw new Error('Usage: --setup <workDir> | --run <workDir> <pairJson> <reportJson>')
}
