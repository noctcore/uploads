import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';

// Project Pages for github.com/noctcore/uploads serve from
// https://noctcore.github.io/uploads/. A wrong `base` still builds green and
// 404s every asset, which is why scripts/check-build.ts reads the emitted HTML.
export default defineConfig({
  site: 'https://noctcore.github.io',
  base: '/uploads',
  trailingSlash: 'always',
  // The changelog was served at /reference/changelog/ from 0.1.0 on. Astro does not prefix a
  // redirect target with the base, so it names it.
  redirects: { '/reference/changelog': '/uploads/changelog/' },
  integrations: [
    starlight({
      title: '@noctcore/uploads',
      logo: {
        light: './src/assets/brand/logo-light.svg',
        dark: './src/assets/brand/logo-dark.svg',
        replacesTitle: true,
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/tokens.css', './src/styles/theme.css'],
      expressiveCode: {
        themes: ['github-dark-default', 'github-light'],
        // Long install commands wrap instead of hiding their tail behind a scrollbar.
        defaultProps: { overridesByLang: { 'sh,bash,shell': { wrap: true } } },
        styleOverrides: {
          borderRadius: 'var(--nc-radius)',
          borderColor: 'var(--nc-line-soft)',
          codeBackground: 'var(--nc-code-bg)',
          codeFontFamily: 'var(--nc-font-mono)',
          uiFontFamily: 'var(--nc-font)',
          frames: {
            editorBackground: 'var(--nc-code-bg)',
            editorTabBarBackground: 'var(--nc-bg-raised)',
            editorActiveTabBackground: 'var(--nc-code-bg)',
            editorActiveTabIndicatorTopColor: 'var(--nc-accent)',
            editorActiveTabIndicatorBottomColor: 'transparent',
            editorTabBarBorderBottomColor: 'var(--nc-line-soft)',
            terminalBackground: 'var(--nc-code-bg)',
            terminalTitlebarBackground: 'var(--nc-bg-raised)',
            terminalTitlebarBorderBottomColor: 'var(--nc-line-soft)',
            frameBoxShadowCssValue: 'none',
          },
        },
      },
      description:
        'Safe uploads for Node and NestJS: single-use grants, a sealed copy that is checked instead of the bytes the client can still change, a content sniff, a fail-closed malware scan and a sweep for what was never claimed.',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/noctcore/uploads' }],
      editLink: { baseUrl: 'https://github.com/noctcore/uploads/edit/main/site/' },
      sidebar: [
        { label: 'Overview', link: '/' },
        {
          label: 'Learn',
          items: [
            { label: 'Why this exists', link: '/learn/overview/' },
            { label: 'The upload lifecycle', link: '/learn/lifecycle/' },
            { label: 'The attack table', link: '/learn/attacks/' },
            { label: 'The threat model', link: '/learn/threat-model/' },
          ],
        },
        {
          label: 'Build',
          items: [
            { label: 'Getting started', link: '/build/getting-started/' },
            { label: 'NestJS', link: '/build/nestjs/' },
            { label: 'Object stores', link: '/build/stores/' },
            { label: 'Scanning with clamd', link: '/build/scanning/' },
            { label: 'Sweeps', link: '/build/sweeps/' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Configuration', link: '/reference/configuration/' },
            { label: 'Errors and refusals', link: '/reference/errors/' },
            { label: 'Boot refusals', link: '/reference/boot-refusals/' },
            { label: 'API reports', link: '/reference/api/' },
            { label: 'Stability and support', link: '/reference/stability/' },
          ],
        },
        { label: 'Changelog', link: '/changelog/' },
      ],
    }),
  ],
  vite: {
    // Starlight renders some Markdown through Satteri, whose native binding is an
    // optional dependency that Bun's isolated linker keeps next to `satteri` only.
    // Leave it external in Astro 7's prerender environment.
    environments: { prerender: { resolve: { external: ['satteri'] } } },
  },
});
