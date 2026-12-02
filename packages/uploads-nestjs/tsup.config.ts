import { defineConfig } from 'tsup';

// Dual ESM and CommonJS output, each with its own declarations (.d.ts and
// .d.cts), because NestJS apps are usually CommonJS builds while ESM tools
// consume the package too. Two entries: the module and route, and the sweeps
// (`@noctcore/uploads-nestjs/sweeps`), which alone import @noctcore/jobs.
export default defineConfig({
  entry: { index: 'src/index.ts', sweeps: 'src/sweeps.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
});
