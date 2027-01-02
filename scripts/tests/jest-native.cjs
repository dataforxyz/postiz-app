// Jest 29 cannot load these ESM dependency trees in its CommonJS VM.
// Use Node 22's native loader for the real third-party implementations.
const nativeRequire = process
  .getBuiltinModule('node:module')
  .createRequire(__filename);
for (const name of [
  'file-type',
  'music-metadata',
  'nostr-tools',
  '@langchain/langgraph',
  'isomorphic-dompurify',
]) {
  jest.doMock(name, () => nativeRequire(name), { virtual: true });
}
