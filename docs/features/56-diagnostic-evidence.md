# Diagnostic evidence

## Context

A late plugin load and a cancelled compilation can finish after a replacement is already live. Wall clocks across machines cannot establish which result belonged to a request. Log text can expose a user's project even after credentials have been removed.

## Decisions

A renderer action records its current stage and the time spent in that stage at the point of failure, cancellation or completion. This is local elapsed time, including waits. Only recognized reasons survive projection. A loader exception ends the attempt before the fault handler can deactivate the plugin. Only a separately invalidated attempt can yield a late activation replay.

A failed build can still provide clickable diagnostics. Their file watches live until the inputs change or the view closes. Releasing them cannot turn a completed build into a cancellation.

The shell summary uses the current filter and the shell's own sequence order. It measures time relative to the first included shell event using a monotonic clock. A renderer timestamp cannot locate that event in a compilation. An older shell without timing fields leaves the timeline incomplete. The preview distinguishes rows omitted by its limit from evictions reported by the shell. Only a fixed channel category and severity are included, together with the catalog state, decision and count when partition cleanup reports them. No free-form code, log message or address enters the summary.

A successful shell clear broadcasts the last sequence removed to all windows. The same boundary filters live entries and the initial asynchronous list. A newer entry delivered before the clear acknowledgement survives. Clearing also invalidates a preview that might contain an older entry.

Each completed statistics or compilation response can carry a snapshot of its task pool. Counts and the oldest outstanding age cover only the requesting Hub connection. Capacity belongs to the whole node, so an otherwise idle connection can see a busy refusal. Termination counts describe outcomes since connection, including prior cancellations and failures. A partial or size-limited scan counts as a returned result. A compiler result without a PDF counts as a failure. A cancellation without a later response cannot prove that cleanup finished. A missing or malformed snapshot does not invalidate timings or the operation’s result.

A later reply can distinguish a cancellation still draining from one that already released its slot. Each task pool keeps only the most recent cancellation on the requesting connection. Its work interval ends when the node observes cancellation. Cleanup continues until the last tracked operation releases capacity. The elapsed cleanup time remains a lower bound while that slot is held. An earlier cancellation finishing late cannot update this observation. A request cancelled before admission has no slot timing. Multiple windows can share the connection, so this observation alone cannot identify which renderer initiated that cancellation.

When local recording is enabled, the next request from the same view can ask whether the pool still describes its last cancelled action. Only the node compares the two random keys. The reply gives a match flag, never the key. A match can link to a local action still in the window's timeline. Missing keys, an intervening cancellation, clearing the timeline or an older peer leave the observation unattributed. This is diagnostic evidence only and cannot establish identity.

The renderer can record a fault before Output loads. Output owns subscriptions and remote reads for its activation, independent of dock visibility. Retiring it cancels pending reads and stops recording.

The Output panel previews a snapshot of the current filter. The default report excludes log text. Copy and compressed download use the exact same preview text. Including visible redacted messages requires a separate choice. Closing or changing the preview cancels compression. The user controls clipboard history and downloaded files. The replay tool accepts a single bounded JSON document, so no archive entry can supply an extraction path. An investigator can supply an expected build independently of the report. A different desktop build alone cannot prove that a paired hub is out of date.

The renderer records local ordering and elapsed time with anonymous identifiers for each action and owner. Reusing a plugin name creates a different owner. A late completion refers to the invalidated action. A tool row contributes dimensions when opened, and a compilation contributes lifecycle events. Neither contributes the underlying text.

Use each process’s monotonic clock for its own timings. The hub’s wait includes the node’s work. Adding those durations would double count it. Cancellation records the renderer’s decision and cannot establish when the node stopped.

A project scan uses the same request association. Its node counts describe the moment the scan returned, including directory opens, entries visited and any system calls or cleanup still pending. A nonzero count can reflect a closing reader. A missing count gives no evidence of cleanup. These records omit directory names, file types and contents.

Pane metadata, pane status and workspace indicators have separate subscription counts. Several listeners can share one provider subscription. A late callback increments the discarded count each time, but only the first late callback per retired subscription enters the timeline. This keeps a broken producer from filling the recorder. The replay requires the original subscription, invalidation and late callback in order. Counts alone cannot establish that sequence.

File reads appear only if the file watch service is already available. Inspecting resources must never load the explorer or start a watch. Counts describe renderer requests, so one batch can cover many paths and several editor panes can share a read. A cancelled request remains active until the transport settles. File paths, identities and contents are absent.

Shared reader counts separate list refreshes, independently keyed reads and startup snapshots. Pending work owns publication rights. A queued refresh belongs to one pending read even when several callers request it. A cancelled read may continue draining until its underlying operation settles. The discarded count advances when a superseded result or error arrives. Publication age measures time since the group last delivered a fulfilled read to its owner. It cannot establish the freshness of a particular cached value. Only aggregate counters and a monotonic timestamp per group survive completion. Request keys, owners and response data never enter this accounting.

The global preview includes a point-in-time count of plugin activations and resources still owned by them. Service requests count pending hooks separately from their callers because several callers can share one import. Retired and failed hooks count exits since the renderer started. The oldest pending activation and oldest service request use the renderer clock. These totals exclude plugin names, service names and callback data. They describe the current renderer only.

Price observations come from checks already performed. An attempted refresh and the last successful refresh can differ. The snapshot version identifies rates available for new estimates. Previously priced records can have different versions. A node that omitted its version is distinguishable from one that used another version. An ambiguous price means a model had only an unapproved prefix match. The hub counts distinct provider and model pairs per machine. Any missing, stale, incomplete or omitted node makes the total unknown. No comparison needs model identifiers or spend in the diagnostic report.

## Invariants

Do not construct a total timeline by aligning wall clocks. An absent build, missing source or broken chain is missing evidence. The [developer replay command](../reference.md#diagnostic-replay) selects fixed synthetic tests for complete scenarios. A different owner, scenario or predecessor on the same action breaks that chain. Unrelated actions may complete between two steps. The runner checks that the selected assertion ran in the expected file because a test filter that matches nothing can still exit successfully. A test passing describes the fixture, without establishing that the original environment behaved identically.

A change of session invalidates the preview and outstanding reads. Preserve the source of each entry when redacting identifiers. See [security](../../SECURITY.md).
