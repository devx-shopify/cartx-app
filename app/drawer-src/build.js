const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');

const watch = process.argv.includes('--watch');
const outfile = path.resolve(__dirname, '../../extensions/cart-max-drawer/assets/cartmax.js');
const assetsDir = path.resolve(__dirname, '../../extensions/cart-max-drawer/assets');

const config = {
  entryPoints: [path.resolve(__dirname, 'src/index.jsx')],
  bundle: true,
  outfile: outfile,
  format: 'iife',
  target: 'es2018',
  minify: false,
  jsx: 'transform',
  jsxFactory: 'h',
  jsxFragment: 'Fragment',
  tsconfigRaw: '{}',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
};

if (watch) {
  esbuild.context(config).then(function (ctx) {
    ctx.watch();
    console.log('Watching for changes...');
  });
} else {
  esbuild.build(config).then(function () {
    console.log('Build complete:', outfile);
  });
  // Self-hosted dotLottie player for Lottie confetti. Shopify requires apps to
  // declare every outside origin their storefront code contacts
  // ([network_access] in shopify.app.toml); serving the player from the
  // extension's own assets keeps that list empty (no unpkg.com).
  // Code splitting keeps the lazy renderers (svg/canvas/html, ~250KB each) as
  // separate chunks, so a shopper downloads only the one in use, as before.
  // Extension assets must be a flat folder, hence the prefixed chunk names.
  fs.readdirSync(assetsDir)
    .filter(function (f) { return /^cartx-lottie-.*\.js$/.test(f); })
    .forEach(function (f) { fs.unlinkSync(path.join(assetsDir, f)); });
  esbuild.build({
    entryPoints: { 'cartx-lottie-player': require.resolve('@dotlottie/player-component/dist/dotlottie-player.mjs') },
    bundle: true,
    splitting: true,
    outdir: assetsDir,
    chunkNames: 'cartx-lottie-[hash]',
    format: 'esm',
    target: 'es2018',
    minify: true,
    legalComments: 'none',
  }).then(function () {
    console.log('Build complete: cartx-lottie-player.js (+ chunks)');
  });
}
