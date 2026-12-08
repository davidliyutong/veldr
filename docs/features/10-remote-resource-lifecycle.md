# 10 · Remote resource lifecycle

The rules behind the ownership and reclamation of every process and file the product creates on machines. What each resource is, its limits and what reclaims it are listed in [deployment](../deployment.md#remote-resources) (AGENTS.md rule 6).

## Context

The hub and its nodes start processes and write files on shared machines. Several hubs reach one machine, nodes can be killed abruptly, and code-server holds hundreds of megabytes; left alone, this exhausts memory and disk the user shares with others. Quotas and the user's own programs are non-goals.

## Decisions

- **Every process has an owner that ends it, and nothing depends on a clean hub shutdown**: a node ends shortly after its last client ([39](39-nodes.md)), and what it starts ends with its own clients or an idle timeout, not with the hub.
- **What the user's programs depend on outlives the node.** The terminal core and its programs belong to the user's account and run until the user stops the core ([21](21-terminal-core.md)). Rejected: a terminal core owned by the node, where a network drop or a hub restart would end the user's programs. The chat host is a hidden terminal of the core that ends by itself once idle ([37](37-agent-chats.md)). A terminal core nobody uses any more therefore runs until the user stops it, from the machine's menu or with `node stop --terminal-core`.
- **code-server has one owner and an idle timeout.** Its pid file names the process, when it started and the node that owns it, which stops only its own and hands it over on takeover; a starting node ends one whose owner is gone. A pid alone may name another program by then, so a process is signalled only while its start time matches the record. The hub releases code-server after `--code-server-idle` without a connection, unless another hub uses it. Rejected: keeping it until the node exits, since nodes live as long as a hub is connected, often days.
- **Logs are bounded while their writers run**, not only when they start, since a node runs for weeks: past the bound, the end is copied to an old file and the log emptied in place, where its writers, which append, go on (`backend/machine/logbound.ts`).
- **Files are retained by age** (`backend/machine/housekeeping.ts`), and shared versioned directories (builds, code-server, encoders) go only once unused, touched while in use. Rejected: deleting other versions at once, where two hubs of different builds would delete each other's files.
