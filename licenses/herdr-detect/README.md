# herdr's agent detection rules

`backend/features/agents/machine/detect/manifests/*.toml` are the agent
detection manifests of [herdr](https://github.com/herdrdev/herdr) v0.9.5
(`src/detect/manifests/` at tag `v0.9.5`, commit 2ecf19a), copied unchanged.
They are licensed under the Apache License 2.0, [LICENSE](LICENSE); herdr's
repository has no NOTICE file. The machine side built from this project
embeds them, and `backend/features/agents/machine/detect` evaluates them the
way herdr's `src/detect` does (regions, gates, priorities); that code is
this project's (MIT), and so are the rules of
`backend/features/agents/machine/detect/amendments/*.toml`, which it adds
to those of herdr's manifest of the same id: they are not herdr's, and
herdr's files stay as herdr ships them.
