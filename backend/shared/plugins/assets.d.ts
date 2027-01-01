declare module '*?base64' {
  const base64: string;
  export default base64;
}

declare module '*?gzip' {
  const bundle: { gz: string; digest: string };
  export default bundle;
}
