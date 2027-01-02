# 54 · Project statistics

## Context

A project can be remote and much larger than the files open in editors. The panel counts saved files on request. Unsaved changes stay in their editors, and files changed during the walk need not represent one atomic snapshot.

## Decisions

The machine sends aggregates only. Active scans and completed counts are keyed by machine and folder, continue in the background (reported in status bar tasks) across sidebar hides or switches, and end only on explicit cancellation or plugin, machine or access loss. A budget or read failure leaves explicitly partial counts. Cancellation discards the response.

Language detection shares filename and interpreter precedence with highlighting. A script header is a hint. A leading UTF-8 BOM and the editor's normalization of line endings must not change the result. The detector reads simple literal interpreter arguments without evaluating shell expressions. A truncated word cannot name a language. Physical lines follow the editor's CR, LF and CRLF boundaries while byte counts describe the saved file.

Counting comments is approximate. Quotes on a single line protect comment markers and code takes precedence on a mixed line. Embedded languages, nested comments and multiline strings would require language parsers on every node. Unknown text stays visible as a separate group.

The walk inherits the common subset of nested ignore rules. Statistics also recognizes simple Linguist generated and vendored assignments in directory attributes. Closer assignments may override either attribute independently. This avoids launching Git and executing repository helpers. Complex Git quoting and macros are outside this subset.

## Security

Exclude protected local state before aggregating. A total has no file names left to filter. Skip links and non-regular files, and retain a cancelled read’s resource slot through cleanup.
