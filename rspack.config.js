const path = require('path');
const { readFileSync, readdirSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { brotliCompressSync, constants: zlib } = require('node:zlib');
const { BannerPlugin, Compilation, sources, util } = require('@rspack/core');
const preset = require('@lark-apaas/fullstack-rspack-preset/preset.config.js');
const { createPackedUpsHtml } = require('./client/immersive-ups-build.cjs');
const campusScene = require('./client/campus-scene.json');

// Raw JavaScript banners corrupt the first CSS rule during minification.
const safePreset = {
  ...preset,
  plugins: preset.plugins.map((plugin) =>
    plugin instanceof BannerPlugin
      ? new BannerPlugin({
          banner: `window.__RELEASE_COMMIT_ID__ = ${JSON.stringify(process.env.RELEASE_ID || new Date().toISOString())};`,
          raw: true,
          test: /\.[cm]?js$/i,
        })
      : plugin,
  ),
};

const isDev = process.env.NODE_ENV !== 'production';
const clientBasePath = normalizeBasePath(process.env.CLIENT_BASE_PATH || '');
const serverPort = process.env.SERVER_PORT || '3000';
const serverProtocol =
  process.env.HTTPS_CERT_PATH && process.env.HTTPS_KEY_PATH ? 'https' : 'http';
const serverTarget = `${serverProtocol}://localhost:${serverPort}`;

function normalizeBasePath(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed || trimmed === '/') return '';
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}`;
}

// Only the shared application shell. Route scripts and business data remain lazy.
function preloadShellAssets(chunks) {
  var pathname = location.pathname.toLowerCase().replace(/\/+$/, '');
  var network = navigator.connection;
  if (pathname === '/monthly-schedule/apply/change' || pathname === '/employee-onboarding' ||
      pathname === '/alarm-tag-anomalies' || /[?&]feishu_auth(?:=|&|$)/.test(location.search) ||
      (network && (network.saveData || /2g$/.test(network.effectiveType)))) return;
  chunks.forEach(function (file) {
    var hint = document.createElement('link');
    hint.rel = 'preload';
    hint.as = /\.css$/.test(file) ? 'style' : 'script';
    hint.href = '/' + file;
    document.head.appendChild(hint);
  });
}

class ShellAssetHints {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('ShellAssetHints', compilation => {
      compilation.hooks.processAssets.tap({
        name: 'ShellAssetHints', stage: Compilation.PROCESS_ASSETS_STAGE_REPORT + 1,
      }, () => {
        const index = compilation.getAsset('index.html');
        const shell = compilation.chunkGroups.find(group =>
          !group.isInitial() && group.origins.some(origin => origin.request === './app-entry'));
        if (!index || !shell || clientBasePath) return;
        const chunks = shell.getFiles().filter(file =>
          /^chunks\/[\w-]+\.[\da-f]{8}\.(?:js|css)$/i.test(file) && compilation.getAsset(file));
        if (!chunks.length) return;
        const hints = '<script>(' + preloadShellAssets.toString() + ')(' + JSON.stringify(chunks) + ');</script>';
        const html = index.source.source().toString();
        compilation.updateAsset(index.name, new sources.RawSource(html.replace('</head>', () => hints + '</head>')));
      });
    });
  }
}

const precompressScenario = {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('PrecompressBuiltinScenario', compilation => {
      compilation.hooks.processAssets.tap({ name: 'PrecompressBuiltinScenario', stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_TRANSFER }, () => {
        const directory = path.join(__dirname, 'client/public/immersive-scenarios');
        for (const name of readdirSync(directory)) {
          if (!/^ups-maintenance-bypass\.[0-9a-f]{8}\.htm$/.test(name)) continue;
          const original = path.join(directory, name);
          compilation.fileDependencies.add(original);
          const html = readFileSync(original);
          compilation.emitAsset(`immersive-scenarios/${name}.br`, new sources.RawSource(brotliCompressSync(html, {
            params: { [zlib.BROTLI_PARAM_QUALITY]: 5 },
          })));
          const packed = createPackedUpsHtml(html);
          const version = createHash('sha256').update(packed).digest('hex').slice(0, 8);
          compilation.emitAsset(`immersive-scenarios/ups-maintenance-bypass.${version}.htm.br`, new sources.RawSource(brotliCompressSync(packed, {
            // The packed download is compressed once at build time, never per viewer.
            params: { [zlib.BROTLI_PARAM_QUALITY]: 11 },
          })));
        }
      });
    });
  },
};

const emitCampusScene = {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('EmitCampusScene', compilation => {
      compilation.hooks.processAssets.tap({
        name: 'EmitCampusScene', stage: Compilation.PROCESS_ASSETS_STAGE_REPORT,
      }, () => {
        const name = /^campus-([a-f0-9]{12})\.htm$/.exec(campusScene.file);
        if (!name) throw new Error('Invalid portal model name');
        const assetName = `portal/${campusScene.file}`;
        const file = path.join(__dirname, 'client/public', assetName);
        compilation.fileDependencies.add(file);
        const html = readFileSync(file);
        if (!createHash('sha256').update(html).digest('hex').startsWith(name[1])) {
          throw new Error(`Portal model fingerprint differs: ${assetName}`);
        }
        const existing = compilation.getAsset(assetName);
        if (existing && !Buffer.from(existing.source.buffer()).equals(html)) {
          throw new Error(`Copied portal model differs: ${assetName}`);
        }
        if (!existing) {
          compilation.emitAsset(assetName, new sources.RawSource(html));
        }
      });
    });
  },
};

module.exports = util.cleverMerge({ ...safePreset, plugins: isDev ? safePreset.plugins : [...safePreset.plugins, new ShellAssetHints(), precompressScenario, emitCampusScene] }, {
  entry: {
    main: './client/src/index.tsx',
  },
  resolve: {
    tsConfig: {
      configFile: path.resolve(__dirname, './tsconfig.app.json'),
    },
    alias: {
      '@': path.resolve(__dirname, 'client/src'),
    },
  },
  output: {
    clean: true,
    filename: '[name].js', // main.js 保持原名
    chunkFilename: 'chunks/[name].[contenthash:8].js', // 动态 chunk 放入 chunks 目录，带 hash
  },
  devServer: isDev
    ? {
        proxy: [
          {
            context: [`${clientBasePath}/api`],
            target: serverTarget,
            changeOrigin: true,
            secure: false,
          },
          {
            context: [`${clientBasePath}/__innerapi__`],
            target: serverTarget,
            changeOrigin: true,
            secure: false,
          },
        ],
      }
    : undefined,
  optimization: isDev
    ? {}
    : {
        splitChunks: {
          chunks: 'async', // 只对动态 import 进行分割
          minSize: 20000, // 最小 20KB 才分割
          cacheGroups: {
            // 将动态 import 的 node_modules 单独打包
            asyncVendors: {
              test: /[\\/]node_modules[\\/]/,
              chunks: 'async',
              name: false,
              priority: 10,
              maxAsyncSize: 350000,
              reuseExistingChunk: true,
            },
          },
        },
      },
});
