// Bun embeds the module as a file in the standalone executable.
declare module '*.wasm' {
  const path: string;
  export default path;
}
