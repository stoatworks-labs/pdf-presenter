import { useCallback, useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { loadPdf, getSections, renderPageContain } from './pdf'
import type { ScreenBlank } from '../../shared/output'
import type { TransitionSettings } from '../../shared/transitions'
import { loadTransitionSettings, saveTransitionSettings } from './transitionStorage'
import { controlKeyAction } from '../../shared/keys'
import type { ControlKeyAction } from '../../shared/keys'
import { isModalOpen } from './components/modalState'
import NowNext from './components/NowNext'
import Thumbnail from './components/Thumbnail'
import OutputControl from './components/OutputControl'
import Transport from './components/Transport'
import OscControl from './components/OscControl'
import DiagnosticsPanel from './components/DiagnosticsPanel'
import SetDefaultPdfAppControl from './components/SetDefaultPdfAppControl'
import AutoAdvanceControl from './components/AutoAdvanceControl'
import TransitionControl from './components/TransitionControl'
import { handleOscAction, allFeedback } from './osc/protocol'
import type { OscSnapshot, OscSection } from './osc/protocol'

/** Whether a drag carries files at all. The names and types of what is being
 *  dragged are not readable until the drop, so this is all there is to go on. */
function dragHasFiles(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes('Files')
}

/** A dropped file as the same shape the Open dialog returns. Read in the page,
 *  so it works the same in the desktop app and the browser build. */
function readDroppedPdf(file: File): Promise<{ filePath: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = (): void => reject(reader.error ?? new Error('Could not read the file'))
    reader.onload = (): void => {
      // A data: URL is "data:<type>;base64,<bytes>"; the bytes are what loadPdf takes.
      const url = reader.result as string
      resolve({ filePath: file.name, data: url.slice(url.indexOf(',') + 1) })
    }
    reader.readAsDataURL(file)
  })
}

/** The page a Next lands on, for every way of asking for one: the button, a
 * key, OSC and the auto-advance timer. With loop on, Next from the last page
 * goes back to the first; with it off it stays put. */
function stepForward(page: number, totalPages: number, loop: boolean): number {
  if (totalPages === 0) return page
  if (page < totalPages) return page + 1
  return loop ? 1 : page
}

function App(): React.JSX.Element {
  const [fileName, setFileName] = useState<string | null>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pdfData, setPdfData] = useState<string | null>(null)
  const [currentPage, setCurrentPage] = useState(1)
  const [totalPages, setTotalPages] = useState(0)
  const [outputOpen, setOutputOpen] = useState(false)
  const [screenBlank, setScreenBlank] = useState<ScreenBlank>('none')
  const [hideCursor, setHideCursor] = useState(false)
  const [oscRunning, setOscRunning] = useState(false)
  const [oscActionsEnabled, setOscActionsEnabled] = useState(true)
  const [oscFeedbacksEnabled, setOscFeedbacksEnabled] = useState(true)
  const [filesEnabled, setFilesEnabled] = useState(false)
  const [filesFolderRelative, setFilesFolderRelative] = useState<string | null>(null)
  const [filesFolderFullPath, setFilesFolderFullPath] = useState<string | null>(null)
  const [sections, setSections] = useState<OscSection[]>([])
  const [laserPointerEnabled, setLaserPointerEnabled] = useState(false)
  const [autoAdvanceEnabled, setAutoAdvanceEnabled] = useState(false)
  const [autoAdvanceIntervalSec, setAutoAdvanceIntervalSec] = useState(5)
  const [autoAdvancePaused, setAutoAdvancePaused] = useState(false)
  const [loop, setLoop] = useState(false)
  // Restored from the last session rather than reset to Cut on every launch —
  // see transitionStorage.ts.
  const [transition, setTransitionState] = useState<TransitionSettings>(loadTransitionSettings)
  const oscSnapshotRef = useRef<OscSnapshot>({
    currentPage: 1,
    totalPages: 0,
    fileName: null,
    screenBlank: 'none',
    outputOpen: false,
    actionsEnabled: true,
    feedbacksEnabled: true,
    filesEnabled: false,
    filesFolderRelative: null,
    filesFolderFullPath: null,
    sections: [],
    laserPointerEnabled: false,
    autoAdvanceEnabled: false,
    autoAdvancePaused: false,
    loop: false,
    transition: loadTransitionSettings()
  })

  const totalPagesRef = useRef(0)
  useEffect(() => {
    totalPagesRef.current = totalPages
  }, [totalPages])

  // A ref for the same reason as totalPagesRef: the key and OSC handlers are
  // subscribed once and must see the current setting, not the first one.
  const loopRef = useRef(false)
  useEffect(() => {
    loopRef.current = loop
  }, [loop])

  // Only a functional updater and refs, so the once-subscribed effects below
  // can hold onto it without going stale.
  const goNext = (): void => {
    setCurrentPage((p) => stepForward(p, totalPagesRef.current, loopRef.current))
  }

  // Read by the onAction effect below (subscribed once, [] deps) so a
  // wallpaper request always renders the actually-current page rather than
  // whatever was current on the very first render.
  const docPageRef = useRef({ doc, currentPage })
  useEffect(() => {
    docPageRef.current = { doc, currentPage }
  })

  useEffect(() => {
    return window.api.output.onOpenChanged(setOutputOpen)
  }, [])

  // Patch rather than replace, so an OSC message that sets only the duration
  // leaves the effect and direction alone.
  const applyTransition = useCallback((patch: Partial<TransitionSettings>): void => {
    setTransitionState((current) => ({ ...current, ...patch }))
  }, [])

  useEffect(() => {
    saveTransitionSettings(transition)
  }, [transition])

  // Keep the fullscreen Output window in sync with whatever the presenter is
  // currently looking at, whenever it's open.
  useEffect(() => {
    if (!outputOpen || !pdfData) return
    window.api.output.pushState({
      data: pdfData,
      currentPage,
      screenBlank,
      hideCursor,
      laserPointerEnabled,
      transition
    })
  }, [outputOpen, pdfData, currentPage, screenBlank, hideCursor, laserPointerEnabled, transition])

  useEffect(() => {
    window.api.osc.isRunning().then(setOscRunning)
    return window.api.osc.onStatusChanged(setOscRunning)
  }, [])

  useEffect(() => {
    window.api.files.getConfig().then((config) => {
      setFilesEnabled(config.enabled)
      setFilesFolderRelative(config.relativeToHome)
      setFilesFolderFullPath(config.folderPath)
    })
  }, [])

  // Timed auto-advance — stops at the last page unless Loop is on, matching
  // a presenter's expectation of what "the end of the deck" means. With Loop
  // on it wraps to the first page and keeps going, as every Next does.
  useEffect(() => {
    if (!autoAdvanceEnabled || autoAdvancePaused || totalPages === 0) return
    const timer = setInterval(() => {
      goNext()
    }, autoAdvanceIntervalSec * 1000)
    return () => clearInterval(timer)
  }, [autoAdvanceEnabled, autoAdvancePaused, autoAdvanceIntervalSec, totalPages])

  // Keeps a ref-mirrored snapshot of everything the OSC action dispatcher
  // and feedback builders need, and reactively resends feedback whenever
  // any of it changes.
  useEffect(() => {
    const snapshot: OscSnapshot = {
      currentPage,
      totalPages,
      fileName,
      screenBlank,
      outputOpen,
      actionsEnabled: oscActionsEnabled,
      feedbacksEnabled: oscFeedbacksEnabled,
      filesEnabled,
      filesFolderRelative,
      filesFolderFullPath,
      sections,
      laserPointerEnabled,
      autoAdvanceEnabled,
      autoAdvancePaused,
      loop,
      transition
    }
    oscSnapshotRef.current = snapshot
    if (oscRunning && oscFeedbacksEnabled) {
      allFeedback(snapshot).forEach((m) => window.api.osc.send(m.address, m.args))
    }
  }, [
    currentPage,
    totalPages,
    fileName,
    screenBlank,
    outputOpen,
    oscActionsEnabled,
    oscFeedbacksEnabled,
    filesEnabled,
    filesFolderRelative,
    filesFolderFullPath,
    sections,
    laserPointerEnabled,
    autoAdvanceEnabled,
    autoAdvancePaused,
    loop,
    transition,
    oscRunning
  ])

  const applyPdfResult = async (result: { filePath: string; data: string }): Promise<void> => {
    const loaded = await loadPdf(result.data)
    // Either separator: a Windows path has no '/', so the titlebar showed all of it.
    setFileName(result.filePath.split(/[\\/]/).pop() ?? result.filePath)
    setPdfData(result.data)
    setDoc(loaded)
    setTotalPages(loaded.numPages)
    setCurrentPage(1)
    setSections(await getSections(loaded))
  }

  useEffect(() => {
    return window.api.osc.onAction((action) => {
      handleOscAction(action, oscSnapshotRef.current, {
        goToPage: (page) => setCurrentPage(page),
        nextPage: goNext,
        previousPage: () => setCurrentPage((p) => Math.max(p - 1, 1)),
        setScreenBlank: (next) => setScreenBlank(next),
        openOutput: () => window.api.output.open(),
        closeOutput: () => window.api.output.close(),
        setLaserPointerEnabled,
        setWallpaper: (width, height) => {
          const { doc, currentPage } = docPageRef.current
          if (!doc) return
          const canvas = document.createElement('canvas')
          renderPageContain(doc, currentPage, canvas, width ?? 1920, height ?? 1080)
            .then(() => {
              const dataUrl = canvas.toDataURL('image/png')
              window.api.wallpaper.set(dataUrl.split(',')[1])
            })
            .catch((err) => console.error('Failed to render wallpaper frame', err))
        },
        setAutoAdvancePaused,
        setLoop,
        setTransition: applyTransition,
        setActionsEnabled: setOscActionsEnabled,
        setFeedbacksEnabled: setOscFeedbacksEnabled,
        refreshFeedback: () => {
          allFeedback(oscSnapshotRef.current).forEach((m) => window.api.osc.send(m.address, m.args))
        },
        setFilesPath: (relativeToHome) => {
          window.api.files.setFolderRelative(relativeToHome).then((config) => {
            setFilesFolderRelative(config.relativeToHome)
            setFilesFolderFullPath(config.folderPath)
          })
        },
        requestFilesList: () => {
          window.api.files.list().then((files) => {
            window.api.osc.send('/pdfpresenter/files', [
              { type: 'string', value: JSON.stringify(files) }
            ])
          })
        },
        openFileByName: (filename) => {
          window.api.files.open(filename).then((result) => {
            if (result) applyPdfResult(result)
          })
        }
      })
    })
  }, [applyTransition])

  // The single place a transport keypress turns into a state change,
  // whichever window it arrived at. Only functional updaters and refs, so the
  // empty-deps effects below can hold onto it without going stale.
  const applyControlAction = useCallback((action: ControlKeyAction): void => {
    switch (action) {
      case 'next':
        goNext()
        break
      case 'previous':
        setCurrentPage((p) => Math.max(p - 1, 1))
        break
      case 'toggle-black':
        setScreenBlank((b) => (b === 'black' ? 'none' : 'black'))
        break
      case 'toggle-white':
        setScreenBlank((b) => (b === 'white' ? 'none' : 'white'))
        break
    }
  }, [])

  useEffect(() => {
    const handleKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      // A popup panel owns the keyboard while it's open — Space belongs to
      // whatever button is focused in it, not to the deck behind it.
      if (isModalOpen()) return
      const action = controlKeyAction(e.key)
      if (!action) return
      // Scrolling the thumbnail strip is what these keys would otherwise do.
      if (action === 'next' || action === 'previous') e.preventDefault()
      applyControlAction(action)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [applyControlAction])

  // Keys pressed while the fullscreen Output window had focus, relayed by the
  // main process (#9). Not gated on isModalOpen: this is a different window
  // entirely, closer to an OSC command than to local typing.
  useEffect(() => {
    return window.api.control.onKeyAction(applyControlAction)
  }, [applyControlAction])

  const openPdf = async (): Promise<void> => {
    const result = await window.api.pdf.open()
    if (!result) return
    await applyPdfResult(result)
  }

  // A PDF double-clicked in the OS, or the one the app was started with.
  // applyPdfResult only calls state setters, so the first render's copy is good
  // for the life of the subscription.
  useEffect(() => {
    return window.api.pdf.onOpenRequested((result) => {
      applyPdfResult(result).catch((err) => console.error('Failed to open the requested PDF', err))
    })
  }, [])

  // Counted, because dragenter and dragleave fire for every element the
  // pointer crosses: the drag has left the window only when they balance.
  const dragDepth = useRef(0)
  const [dropActive, setDropActive] = useState(false)

  const onDragEnter = (e: React.DragEvent): void => {
    if (!dragHasFiles(e)) return
    e.preventDefault()
    dragDepth.current += 1
    setDropActive(true)
  }
  const onDragOver = (e: React.DragEvent): void => {
    if (!dragHasFiles(e)) return
    // Without this the drop never fires, and the window navigates to the file.
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (e: React.DragEvent): void => {
    if (!dragHasFiles(e)) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDropActive(false)
  }
  const onDrop = (e: React.DragEvent): void => {
    if (!dragHasFiles(e)) return
    e.preventDefault()
    dragDepth.current = 0
    setDropActive(false)
    const file = Array.from(e.dataTransfer.files).find(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    )
    // Anything else dropped here is ignored: the deck on screen stays as it is.
    if (!file) return
    readDroppedPdf(file)
      .then(applyPdfResult)
      .catch((err) => console.error('Failed to open the dropped PDF', err))
  }

  return (
    <div
      className="app-shell"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="app-titlebar sw-bar">
        <span className="sw-brand">
          <span className="sw-mark" aria-hidden="true">
            ▷
          </span>
          <span className="app-titlebar-name">{fileName ?? window.api.productName}</span>
        </span>
        <div className="titlebar-actions">
          <OutputControl
            disabled={!doc}
            hideCursor={hideCursor}
            onHideCursorChange={setHideCursor}
          />
          <AutoAdvanceControl
            enabled={autoAdvanceEnabled}
            intervalSec={autoAdvanceIntervalSec}
            paused={autoAdvancePaused}
            loop={loop}
            onEnabledChange={setAutoAdvanceEnabled}
            onIntervalChange={setAutoAdvanceIntervalSec}
            onPausedChange={setAutoAdvancePaused}
            onLoopChange={setLoop}
          />
          <TransitionControl settings={transition} onChange={setTransitionState} />
          <OscControl
            filesEnabled={filesEnabled}
            filesFolderFullPath={filesFolderFullPath}
            onFilesEnabledChange={(enabled) => {
              setFilesEnabled(enabled)
              window.api.files.setEnabled(enabled)
            }}
            onChooseFilesFolder={() => {
              window.api.files.chooseFolder().then((config) => {
                setFilesFolderRelative(config.relativeToHome)
                setFilesFolderFullPath(config.folderPath)
              })
            }}
          />
          <SetDefaultPdfAppControl />
          <DiagnosticsPanel />
          {window.api.toolPage ? (
            <a
              className="titlebar-link"
              href={window.api.toolPage}
              target="_blank"
              rel="noreferrer"
            >
              About this tool
            </a>
          ) : null}
          <button className="transport-btn sw-primary" onClick={openPdf}>
            {fileName ? 'Open Different PDF…' : 'Open PDF…'}
          </button>
          {/* Opens the shared About dialog — see public/about.js, which delegates
              this attribute from the document, so nothing needs importing here.
              One dialog for both builds: the Electron renderer is a web page
              too, and the main process sends target=_blank to the browser.
              Last, at the right-hand end of the navy bar, as on every tool. */}
          <button className="transport-btn" type="button" data-stoatworks-about>
            About
          </button>
        </div>
      </div>

      {doc ? (
        <>
          <NowNext
            doc={doc}
            currentPage={currentPage}
            totalPages={totalPages}
            loop={loop}
            onNavigate={setCurrentPage}
            onPointerPosition={
              laserPointerEnabled ? (pos) => window.api.output.pushLaserPosition(pos) : undefined
            }
          />
          <Transport
            currentPage={currentPage}
            totalPages={totalPages}
            loop={loop}
            onPrev={() => setCurrentPage((p) => Math.max(p - 1, 1))}
            onNext={goNext}
          />
          <div className="thumbnail-strip">
            {Array.from({ length: totalPages }, (_, i) => i + 1).map((page) => (
              <Thumbnail
                key={page}
                doc={doc}
                page={page}
                active={page === currentPage}
                onSelect={setCurrentPage}
              />
            ))}
          </div>
        </>
      ) : (
        <div className="empty-state">Open a PDF, or drop one here, to start presenting.</div>
      )}
      {dropActive ? (
        <div className="drop-overlay" aria-hidden="true">
          <span>{doc ? 'Drop to open this PDF instead' : 'Drop to open this PDF'}</span>
        </div>
      ) : null}
    </div>
  )
}

export default App
