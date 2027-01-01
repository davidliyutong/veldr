# 47 · Agent collaboration and managed configuration

[Chat agents](37-agent-chats.md) can collaborate through MCP. Managed configuration and collaboration require separate opt-ins so users can share project instructions without letting agents control other sessions.

## Enabling collaboration

Install Agent Collaboration in Settings → Plugins before configuring a workspace. Bind enrollment to the hub, machine and workspace. Agents generally discover tools at startup. Require confirmation before interrupting an existing chat to add them. A successful launch alone cannot establish that the server attached. Wait for tool discovery and allow time for both user approval and a peer reply.

Pi can prefer a configured server over an extension with the same name. Use a fresh name and a launch-specific marker to verify the built-in extension before prompting. Keep managed servers separate. In ACP Auto, only the exact injected collaboration server and a known tool qualify for a single-use automatic answer. Neither check authorizes a sensitive action at the hub.

## Identity and trust

[Pairing](08-web-access-and-security.md) gives every device full hub access. Each collaboration session still belongs to the authenticated desktop, device or node that registered it. Session IDs are visible and node headers can be forged. Bind child sessions to the node running them and preserve the original owner and identity for [browser operations](48-agent-browser-cdp.md). [Desktop inspection](08-web-access-and-security.md#local-layout-delegation) needs separate consent.

Check local peers on the node's private MCP socket. Processes under the same operating-system account can read environment credentials. Several hubs can share a node, so the relay may try another hub until one accepts the request. A lost reply after acceptance cannot justify repeating an action.

Enabled workspaces of the same owner share a trust pool. Repeated prompts between peers offer little protection against instructions passed through messages. **An agent can influence a peer running in Full mode.** Separate peers when that risk is unacceptable.

Bind confirmation to one agent session, workspace, action and target. Operating protected terminals, closing user terminals, ending user-started agents, changing focus and automating a browser still require confirmation in Full mode. Reject secrets and approval data in messages and handoffs. See [security guarantees](../../SECURITY.md#agent-collaboration).

## Session supersession and handover

An ordinary switch leaves independent chats. An explicit handover transfers workers and replies. A worker can retain an earlier message or session ID, so chat and MCP handovers share a durable routing decision.

Register the successor before stopping the source and recheck ownership and membership across waits. Commit the source's retirement, its single successor, child ownership and queued message routes together. Repeating the same transfer is safe. Keep the source read-only across restarts and collaboration disablement until the chat or machine is removed.

A lost reply can follow a successful commit. Check the durable link before deleting a provisional successor. If verification fails, keep it and report the uncertainty. Pending reply waiters must follow every transfer and detach from their latest owner so they cannot consume later replies.

The successor already runs when the transfer commits. Queue its worker summary separately so a failed notice preserves the successor and pending work.

## Messages and visible work

A waiting call has first claim on a matching message. Otherwise deliver into the agent's work because agents seldom poll a mailbox. Report when priority steering falls back to waiting. Urgent interruption preserves history and other queued work. Resuming cannot restore an interrupted turn.

Serialize deliveries and bound automatic activity to limit runaway exchanges. A user stop or disabled wake holds messages. [Durable queues](../deployment.md#remote-resources) preserve replies through disconnects. Record actions and targets without message bodies, commands, typed text or URLs.

[Pages own the layout](22-terminal-protocol.md#the-layout-document). Only the page still responsible for an opening may confirm placement. A terminal's tab establishes its workspace once placed. Remote loopback forwarding needs consent. Background reads skip hidden terminals and request no history because [herdr-core](21-terminal-core.md) can scroll the alternate screen for every viewer.

Disabling collaboration rejects calls, cancels waits and approvals and stops managed chats. Preserve user chats and retain setup for any managed resources that could not stop. A [plugin restart](27-plugins.md#hub-plugin-lifetimes) or hub shutdown ends active waits but leaves managed chats, saved workspaces and unacknowledged deliveries in place. Forgetting a machine must clear its setup so a reused ID inherits nothing.

## Managed configuration

The last model used can differ between clients. The hub can preview model-specific limits only when the shared configuration names a model explicitly.

Keep the commit and tag in a private Git repository to record the version that ran. Validate files and credentials before publication. Executable server changes need explicit approval of the bundle digest independently of saving the version. Coalesce concurrent saves within a window. A later edit must discard the previous confirmation even if the earlier publication is still running.

Recheck workspace activation at every start and wake so a sleeping chat cannot outlive revocation. Deactivation stops affected running chats. Verify individual files and the entire bundle before switching atomically. Render per agent without changing home or project files. Distinguish native support from [preamble delivery](37-agent-chats.md#adapters) and unsupported features.
