import { app, BrowserWindow, ipcMain, dialog, nativeTheme, screen, shell } from 'electron'
import { join } from 'path'
import { readFile } from 'fs/promises'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import type { OutputState, LaserPosition } from '../shared/output'
import { controlKeyAction } from '../shared/keys'
import { oscControlServer } from './services/oscControlServer'
import type { OscArg, OscConfig } from '../shared/osc'
import { fileControl } from './services/fileControl'
import { setWallpaper } from './services/wallpaper'
import { localNetworkState } from './local-network'
import { checkPermissionsAtLaunch } from './permissions'
import { setAsDefaultPdfHandler } from './services/defaultPdfHandler'
import { pdfPathFromArgv } from './services/openRequest'
import type { OpenPdfResult } from '../shared/api'
import { collectDiagnostics, init as initDiag, say } from './diag/index.js'
import { installElectronDiagnostics } from './diag/electron.js'

// Before anything that can fail, so a failure during startup is logged and
// captured like any other. An Electron app is several processes, so the
// renderer and GPU hooks go in too - neither raises anything the main
// process's uncaughtException handler can see.
initDiag({
  app: 'pdf-presenter',
  envPrefix: 'PDF_PRESENTER',
  // From package.json via electron-builder, so it cannot drift from the
  // release the way a hand-maintained literal did (every build from
  // 1.3.1 onward logged that version regardless of the real one).
  version: app.getVersion(),
  cwd: app_diag_cwd()
})
installElectronDiagnostics()

if (process.argv.includes('--collect-diagnostics')) {
  // stdout, so it can be used in a script; logging went to stderr.
  say.info(collectDiagnostics())
  app.exit(0)
} else if (!app.requestSingleInstanceLock()) {
  // Already running: the first instance gets this one's command line through
  // 'second-instance' and opens the PDF in the window that is already up.
  // Without the lock, double-clicking a second PDF started a second copy of
  // the app, which then fought the first for the OSC port.
  app.quit()
}

interface DisplayInfo {
  id: number
  label: string
  width: number
  height: number
  internal: boolean
  primary: boolean
}

/** Distinct, self-describing window names — the presenter's console and the
 *  audience-facing output are two very different things to pick out of a
 *  window switcher, and both used to carry the bare app name (#9). */
const CONTROL_WINDOW_TITLE = 'PDF Presenter — Control'

let mainWindow: BrowserWindow | null = null
let outputWindow: BrowserWindow | null = null
let latestOutputState: OutputState | null = null

/** A PDF the OS asked for (a double-click, "Open with", a second launch) that
 *  the control window has not collected yet. Held as a path and read when it
 *  is collected, so the newest request wins and nothing is read twice. */
let pendingOpenPath: string | null = null

async function readPdf(filePath: string): Promise<OpenPdfResult> {
  const data = await readFile(filePath)
  return { filePath, data: data.toString('base64') }
}

/**
 * Open a PDF the OS handed over.
 *
 * The control window pulls it ('pdf:take-requested') rather than being sent
 * it: at launch the request arrives before the page has a listener, and a push
 * to a page that is still loading is dropped (the Output window's lesson). The
 * nudge below covers a window that is already up; a window that is not gets
 * the request when its page mounts.
 */
function requestOpen(filePath: string): void {
  pendingOpenPath = filePath
  say.info(`open requested: ${filePath}`)
  if (!app.isReady()) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    // macOS with every window closed: the app is still running in the Dock.
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  mainWindow.webContents.send('pdf:open-requested')
}

// macOS delivers a double-clicked file as an event, and for the launch that
// started the app it comes before 'ready', so this cannot wait for whenReady.
app.on('open-file', (event, filePath) => {
  event.preventDefault()
  requestOpen(filePath)
})

app.on('second-instance', (_event, argv, workingDirectory) => {
  const filePath = pdfPathFromArgv(argv, workingDirectory)
  if (filePath) {
    requestOpen(filePath)
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    // Started again with no file: bring the running app forward.
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

// Windows and Linux: the file this launch was started with.
const launchPdf = pdfPathFromArgv(process.argv, process.cwd())
if (launchPdf) requestOpen(launchPdf)

// Electron's `dialog.showOpenDialog` has separate overloads for "with parent
// window" vs "no parent" — passing `BrowserWindow | undefined` satisfies
// neither, so branch explicitly rather than fight the type.
function showOpenDialogForMain(
  options: Electron.OpenDialogOptions
): Promise<Electron.OpenDialogReturnValue> {
  return mainWindow && !mainWindow.isDestroyed()
    ? dialog.showOpenDialog(mainWindow, options)
    : dialog.showOpenDialog(options)
}

/** The OS's own name for a screen where it has one, and a stable positional
 *  fallback where it doesn't (Windows frequently reports an empty label). */
function displayLabel(display: Electron.Display, index: number): string {
  return display.label || (display.internal ? 'Built-in Display' : `Display ${index + 1}`)
}

function listDisplays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay()
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    label: displayLabel(d, i),
    width: d.bounds.width,
    height: d.bounds.height,
    internal: d.internal ?? false,
    primary: d.id === primary.id
  }))
}

/** Both windows render the same index.html, so both inherit its <title> the
 *  moment their page loads — which is how the control and output windows
 *  ended up indistinguishable in the window manager, Mission Control and
 *  alt-tab (#9). Refusing the page's title is what makes a per-window name
 *  stick; the `title:` constructor option alone does not survive the load. */
function nameWindow(win: BrowserWindow, title: string): void {
  win.on('page-title-updated', (event) => event.preventDefault())
  win.setTitle(title)
}

/** The shared theme's paper colour for the system's light or dark setting,
 *  which the control window's page follows. The window shows it before the
 *  first paint and wherever a resize outruns the renderer, so a fixed dark one
 *  flashed in light mode. The Output window stays black: it is the audience's. */
function paperColour(): string {
  return nativeTheme.shouldUseDarkColors ? '#0b1621' : '#fafaf8'
}

function loadRenderer(win: BrowserWindow, mode?: string): void {
  const search = mode ? `mode=${mode}` : undefined
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    const url = new URL(process.env['ELECTRON_RENDERER_URL'])
    if (mode) url.searchParams.set('mode', mode)
    win.loadURL(url.toString())
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), search ? { search } : undefined)
  }
}

let oscCheck: NodeJS.Timeout | undefined

/**
 * OSC feedback to another machine needs Local Network access on macOS; feedback
 * to this one does not. The wait is for the settings field, which saves the host
 * on every keystroke.
 */
function checkOscFeedback(delay = 0): void {
  clearTimeout(oscCheck)
  oscCheck = setTimeout(() => {
    const host = oscControlServer.getConfig().remoteHost.trim()
    if (!oscControlServer.isRunning()) return
    if (!host || /^(localhost|127\.[\d.]+|::1)$/i.test(host)) return
    checkPermissionsAtLaunch([
      {
        kind: 'local-network',
        why: `Without it, OSC feedback cannot reach ${host}.`,
        probe: localNetworkState
      }
    ])
  }, delay)
}

function createWindow(): void {
  const win = new BrowserWindow({
    // Wide enough for the whole titlebar to sit on one row; below roughly
    // 1300 the controls need a second row, which is handled but is not the
    // look the presenter view was designed around. Electron clamps this to
    // the work area on smaller screens.
    width: 1400,
    height: 800,
    minWidth: 820,
    minHeight: 600,
    show: false,
    title: CONTROL_WINDOW_TITLE,
    autoHideMenuBar: true,
    backgroundColor: paperColour(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })
  mainWindow = win
  nameWindow(win, CONTROL_WINDOW_TITLE)

  win.on('ready-to-show', () => win.show())

  // Closing the console shouldn't leave the audience-facing Output window
  // orphaned and unreachable — confirmed live as a real bug (Windows):
  // 'window-all-closed' never fires while Output is still open, and closing
  // Output afterward crashes trying to notify an already-destroyed
  // mainWindow (see the 'closed' handler below).
  win.on('close', () => {
    outputWindow?.close()
  })

  if (is.dev) {
    win.webContents.on('console-message', (event) => {
      say.info(`[renderer:${event.level}] ${event.message}`)
    })
  }

  win.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  loadRenderer(win)
}

function closeOutput(): void {
  outputWindow?.close()
}

function openOutput(displayId?: number): void {
  if (outputWindow) return
  const owner = mainWindow
  if (!owner || owner.isDestroyed()) return

  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  const chosen = displayId !== undefined ? displays.find((d) => d.id === displayId) : undefined
  const target = chosen ?? displays.find((d) => d.id !== primary.id) ?? primary

  const win = new BrowserWindow({
    x: target.bounds.x,
    y: target.bounds.y,
    width: target.bounds.width,
    height: target.bounds.height,
    show: false,
    frame: false,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  // Naming it after the display it is actually on, because on a multi-screen
  // rig "which output is this?" is the question the window manager is being
  // asked in the first place.
  nameWindow(win, `PDF Presenter — Output (${displayLabel(target, displays.indexOf(target))})`)

  // Setting fullscreen at construction time can leave the window invisible
  // to the OS window server on macOS; show it plain first, then transition.
  win.once('ready-to-show', () => {
    win.show()
    win.setFullScreen(true)
  })

  // The Output window is a plausible thing to have focused — a single-display
  // machine has nowhere else for focus to go, and on any machine a stray
  // click lands here — so it must not swallow the show's controls (#9).
  // Watching raw input in the main process rather than in the Output
  // renderer catches the keypress wherever focus sits inside the page, and
  // keeps the control window as the single owner of presentation state.
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'Escape') {
      closeOutput()
      return
    }
    const action = controlKeyAction(input.key)
    if (action && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('control:key-action', action)
    }
  })

  if (is.dev) {
    win.webContents.on('console-message', (event) => {
      say.info(`[output:${event.level}] ${event.message}`)
    })
  }

  win.on('closed', () => {
    outputWindow = null
    // The main window may have been closed and reopened (or destroyed
    // outright) by the time this fires — always resolve the *current*
    // module-level mainWindow rather than the `owner` captured above, and
    // guard against it being null/destroyed.
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('output:open-changed', false)
    }
  })

  win.webContents.once('did-finish-load', () => {
    if (latestOutputState) win.webContents.send('output:state', latestOutputState)
  })

  loadRenderer(win, 'output')
  outputWindow = win
  owner.webContents.send('output:open-changed', true)
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.allansargeant.pdf-presenter')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // The control page repaints itself when the system switches mode; its
  // window follows. Read through mainWindow, like the listeners below, because
  // a dock-icon reactivation replaces it.
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(paperColour())
  })

  createWindow()

  // These four listeners live for the app's whole lifetime, not for any one
  // window — they read the current module-level mainWindow (reassigned by
  // createWindow on every dock-icon reactivation) and guard against it being
  // null/destroyed (e.g. mid-shutdown, or an OSC/display event racing the
  // window close) rather than throwing on a stale reference.
  screen.on('display-added', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('output:displays-changed', listDisplays())
    }
  })
  screen.on('display-removed', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('output:displays-changed', listDisplays())
    }
  })

  oscControlServer.on('action', (action) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('osc:action', action)
  })
  oscControlServer.on('status-changed', (running: boolean) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('osc:status-changed', running)
    }
  })
  oscControlServer.loadConfig().then(async (config) => {
    if (!config.autoStart) return
    await oscControlServer.start()
    if (mainWindow?.isVisible()) checkOscFeedback()
    else mainWindow?.once('show', () => checkOscFeedback())
  })
  fileControl.loadConfig()

  ipcMain.handle('pdf:open', async () => {
    const result = await showOpenDialogForMain({
      properties: ['openFile'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return readPdf(result.filePaths[0])
  })
  ipcMain.handle('pdf:take-requested', async () => {
    const filePath = pendingOpenPath
    pendingOpenPath = null
    if (!filePath) return null
    try {
      return await readPdf(filePath)
    } catch (err) {
      // A file that has gone, or an "Open with" on something that is not
      // readable. The window is up with whatever it had; say why in the log.
      say.error(`could not open ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  })

  ipcMain.handle('files:get-config', () => fileControl.getConfig())
  ipcMain.handle('files:set-enabled', (_e, enabled: boolean) => fileControl.setEnabled(enabled))
  ipcMain.handle('files:set-folder-relative', (_e, relativePath: string) =>
    fileControl.setFolderPathRelativeToHome(relativePath)
  )
  ipcMain.handle('files:choose-folder', async () => {
    const result = await showOpenDialogForMain({
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return fileControl.getConfig()
    return fileControl.setFolderPath(result.filePaths[0])
  })
  ipcMain.handle('files:list', () => fileControl.listFiles())
  ipcMain.handle('files:open', (_e, filename: string) => fileControl.openFile(filename))

  ipcMain.handle('output:list-displays', () => listDisplays())
  ipcMain.handle('output:open', (_e, displayId?: number) => openOutput(displayId))
  ipcMain.handle('output:close', () => closeOutput())
  ipcMain.handle('output:is-open', () => outputWindow !== null)
  // Pulled by the Output window itself once its listener is mounted, rather
  // than relying only on the push below — confirmed live that a push sent
  // while the new window is still loading (before its 'output:state'
  // listener is registered) is silently dropped by Electron, and the
  // window's own 'did-finish-load' fallback can itself lose the race if the
  // page finishes loading before the presenter-side push effect runs.
  ipcMain.handle('output:get-state', () => latestOutputState)
  ipcMain.handle('output:push-state', (_e, state: OutputState) => {
    latestOutputState = state
    outputWindow?.webContents.send('output:state', state)
  })
  // High-frequency (mousemove-driven) — deliberately not persisted like
  // latestOutputState above, since replaying a stale position to a
  // freshly-opened Output window has no value (the presenter's mouse has
  // long since moved on).
  ipcMain.handle('output:push-laser-position', (_e, position: LaserPosition | null) => {
    outputWindow?.webContents.send('output:laser-position', position)
  })

  ipcMain.handle('osc:start', async () => {
    await oscControlServer.start()
    checkOscFeedback()
  })
  ipcMain.handle('osc:stop', () => oscControlServer.stop())
  ipcMain.handle('osc:is-running', () => oscControlServer.isRunning())
  ipcMain.handle('osc:get-config', () => oscControlServer.getConfig())
  ipcMain.handle('osc:set-config', async (_e, next: Partial<OscConfig>) => {
    const before = oscControlServer.getConfig().remoteHost
    const config = await oscControlServer.setConfig(next)
    if (config.remoteHost !== before) checkOscFeedback(2000)
    return config
  })
  ipcMain.handle('osc:send', (_e, address: string, args: OscArg[]) =>
    oscControlServer.send(address, args)
  )

  ipcMain.handle('wallpaper:set', (_e, base64Png: string) =>
    setWallpaper(Buffer.from(base64Png, 'base64'))
  )

  ipcMain.handle('defaultPdfApp:set', () => setAsDefaultPdfHandler())

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  oscControlServer.shutdown()
  if (process.platform !== 'darwin') app.quit()
})

/** Repo root when running from source; irrelevant once packaged, where
 *  there is no .git and the git revision reads as 'unknown'. */
function app_diag_cwd(): string {
  return join(__dirname, '../../..')
}
