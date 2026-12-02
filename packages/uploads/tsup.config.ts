import { defineConfig } from 'tsup';

// Dual ESM and CommonJS output, each with its own declarations (.d.ts and
// .d.cts), because NestJS apps are usually CommonJS builds while ESM tools
// consume the package too. Three entries: the core, the clamd scanner
// (`@noctcore/uploads/clamd`) and the conformance suites and fakes
// (`@noctcore/uploads/testing`).
export default defineConfig({
  entry: { index: 'src/index.ts', clamd: 'src/clamd/index.ts', testing: 'src/testing/index.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
});
