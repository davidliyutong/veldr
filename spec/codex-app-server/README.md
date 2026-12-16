# Codex app-server protocol, pinned

The chat host's Codex adapter (`plugins/chat/machine/codex`) speaks Codex's app-server protocol (v2, with `experimentalApi`) of the codex-cli version in `VERSION`, the one the conversations of `spec/vectors/chat/codex/` were recorded with. `codex_app_server_protocol.schemas.json` is the JSON schema that version prints, verbatim; the adapter is written against the types `backend/scripts/codex-schema.ts` generates from it, which `make check` keeps current, and its tests validate the recordings and what the adapter sends against the schema itself.

To move to another version of Codex:

1. Take its schema, which writes the schema and `VERSION` and generates the types again, without running Codex:

   ```sh
   cd backend && bun scripts/codex-schema.ts --fetch <version>
   ```

   or from what that version's `codex` prints:

   ```sh
   codex app-server generate-json-schema --experimental --out DIR
   cd backend && bun scripts/codex-schema.ts --from DIR --version <version>
   ```

2. Run `pnpm -C backend typecheck` and `bun test ../plugins/chat/machine/__tests__/codex` and fix what they report. A method the adapter starts to use goes into the script's lists (`REQUESTS`, `NOTIFICATIONS`) first.
3. Record the conversations of `spec/vectors/chat/codex/` again when their shapes changed, and name the version in [spec/vectors/chat/README.md](../vectors/chat/README.md): the tests check that the recordings are of the pinned version.
