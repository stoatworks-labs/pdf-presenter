import { isAbsolute, resolve } from 'path'

/**
 * The PDF a command line asks for, or null.
 *
 * This is how Windows and Linux hand over a double-clicked file: the path is
 * an argument (`"pdf-presenter.exe" "%1"`, see defaultPdfHandler.ts). macOS
 * sends an 'open-file' event instead and never puts it here.
 *
 * argv[0] is the executable, and what follows it differs by how the app was
 * started: nothing when packaged, the app's own path (`.`) from source, and
 * Chromium's switches in a second instance's copy. So take the last argument
 * that names a .pdf, not one at a fixed index. A relative path is resolved
 * against the directory the command was run from, which for a second instance
 * is that instance's, not ours.
 */
export function pdfPathFromArgv(argv: readonly string[], cwd: string): string | null {
  for (let i = argv.length - 1; i >= 1; i--) {
    const arg = argv[i]
    if (arg.startsWith('-')) continue
    if (!arg.toLowerCase().endsWith('.pdf')) continue
    return isAbsolute(arg) ? arg : resolve(cwd, arg)
  }
  return null
}
