# 55 · LaTeX Studio

## Context

Project files may contain untrusted macros. Editing, navigating a section and inspecting an expression should work without a local TeX installation or permission to run code on the project machine.

## Decisions

The file editor can pair with LaTeX Studio automatically or through Open With. The panel does not start a build when opened. Structural hints track its current text, including unsaved changes. The outline recognizes simple commands without expanding macros, so it cannot establish whether a document would compile. The preview typesets the selection or a formula on the cursor line using the [pane formula renderer](19-formulas-in-panes.md).

When the panel covers the editor, choose **Show source** to focus the editor and **Show LaTeX Studio** to return. The reader keeps its zoom. Editing still invalidates navigation, even after undo. Hiding or switching the right sidebar keeps active compilations, tool checks and reference lookups running (moving an active build to status bar background tasks) and retains the preview, log and results across reopen; only explicit cancellation, **Close PDF preview**, source changes or plugin, machine or access loss end them.

### Building and navigating

Open the main document and check installed tools. Confirm a build only for a trusted project. The first build uses the active TeX file as its entry point and its directory as the project root. When an included file is active, the panel offers to rebuild the original main document or use the active file as a new main document. Both require confirmation. Rebuilding starts from the main file’s latest contents and follows its current references. If the main file no longer includes the active chapter, the panel leaves the previous preview stale and asks the user to review the main file. This lets a user choose the build scope without executing a project configuration. The panel includes simple relative `\input` and `\include` references to `.tex` files beneath that root, using open editor contents first. A literal `\includegraphics[width=3cm]{figures/plot.png}` can include a saved PNG, JPEG or PDF under the main file’s directory. Specify the extension and keep each command on one line. Macro expansion, extension searches and graphics search paths cannot grant access to additional files. The single pdfLaTeX pass does not collect custom packages, generated files or a bibliography database.

The renderer and node derive figure names from the same source syntax. The hub authorizes the exact paths sent to the node. The node checks the declared set against the source snapshots and reads the original files into the private job directory. The desktop starts watching before dispatch and compares file versions with the ones used for the build. A mismatch retires both navigation directions. The desktop checks the node’s tool report before sending a project with figures. A missing capability leaves text-only builds available. A node upgrade requires a fresh tool check. Projects requiring other engines or extra passes still open as text.

A sibling read from disk can acquire a live editor while compilation is in progress or after the PDF is displayed. The build starts watching for that editor before the disk read. Opening identical content preserves navigation. A differing first revision or any subsequent edit invalidates it. Disk inputs also need the file watch service, since an editor may never open. The source reader and watcher share the [file stamp](28-file-explorer.md) so a replacement that preserves size and modification time can retire navigation.

The PDF and its SyncTeX locations share one build identity. The node accepts only source tags resolving to staged inputs. Character positions better identify included text than enclosing boxes, which can refer to the parent paragraph. They approximate a line, so clicking whitespace or a line without a match can yield no destination. The sheet height is needed to change the top-down TeX origin to the PDF origin before the viewer applies crop, rotation and zoom.

Use the line button to highlight a position briefly, or click the PDF to reveal a line in the corresponding editor. The same line can be located again after scrolling away. Neither action triggers the other. A replacement build or an observed input change disables both directions on the previous preview. A failed build keeps the old PDF visible, with its stale status, and offers the first recognized source diagnostic and a separate log. Both outcomes can contribute elapsed times to the [diagnostic preview](56-diagnostic-evidence.md).

A build verifies its staging directory again after the compiler exits. Returning another directory's PDF would break the binding between the reviewed source and the document. Cleanup follows the same [ownership check](10-remote-resource-lifecycle.md).

### References

Citation lookup requires a separate action on the named sibling bibliographies. Choose saved files for a disk snapshot or include open edits to use current buffers first. Changes to those buffers retire the combined index. A failed read leaves no partial list, since a missing file could hide a duplicate. Local search and metadata import compare plain citation keys case-insensitively, including headers split over lines. Duplicate keys cannot be inserted. Insertion replaces the selected range as one undoable edit using the original editor binding and document version.

For an online lookup, open the bibliography itself and explicitly enter a DOI or arXiv identifier. The hub uses [Crossref](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) or the [arXiv API](https://info.arxiv.org/help/api/user-manual.html) for a single record. It spaces lookups to respect [arXiv's access limits](https://info.arxiv.org/help/api/tou.html). Only the entered identifier goes to the provider. Offline hubs reject lookups before resolving a name. Local editing and citation lookup remain available.

A provider supplies data, never a BibTeX program. The proposed entry deliberately uses a generic entry type and escapes TeX control characters. Review it and choose a unique key. Appending is one undoable editor operation on the version reviewed. It does not save the file.

## Security

Project source cannot prescribe a command, a tool path or an arbitrary bibliography path. Checking executable availability is independent of previewing source. A program found on the search path has no implied trust. Shell escape alone cannot confine TeX file access, so compilation also requires a system sandbox and a clean environment. There is no fallback to running in the project directory. See [deployment](../deployment.md#remote-resources) for prerequisites and cleanup.
