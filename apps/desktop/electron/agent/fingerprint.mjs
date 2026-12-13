/**
 * 浏览器指纹：让内置浏览器的 guest 页看起来是一个普通人的 Chrome，而不是 Electron。
 *
 * 为什么需要：
 *  - Electron 默认 UA 带 `Electron/45.x`，`navigator.userAgentData` 缺失或 brands 不对，
 *    `navigator.webdriver`、`window.chrome`、WebGL vendor（SwiftShader）、
 *    `screen` 尺寸与 `outerWidth` 关系、插件列表 —— 这些都是「不是真人浏览器」的硬特征。
 *    很多站点（风控、CDN、登录）会直接给降级页或验证码。
 *  - 这里做的是「让自家浏览器表现得像普通浏览器」：UA / UA-CH / platform / languages /
 *    timezone / screen / 硬件并发 / WebGL / Canvas / Audio / 插件 / connection 全部对齐同一份
 *    画像，且同一会话内保持稳定（每次刷新都变才是异常）。
 *
 * 注入方式：
 *  - 用 CDP `Page.addScriptToEvaluateOnNewDocument`（等价于 Puppeteer 的 evaluateOnNewDocument），
 *    在**页面任何脚本之前**执行，且不受 contextIsolation 影响 —— preload 做不到这一点。
 *  - UA / 时区 / sec-ch-ua 走 `Network.setUserAgentOverride` 与 `Emulation.setTimezoneOverride`，
 *    这样连 HTTP 头和 navigator 都是同一份值，不会出现「头里是 Electron、JS 里是 Chrome」。
 *  - 站点隔离下跨站导航会换渲染进程，所以每次 `did-start-loading` 重新下发一遍（先移除旧脚本）。
 */
import { createHash } from 'node:crypto';

/** 真实存在的 Chrome / Edge Windows 画像。字段必须自洽，否则更容易被抓。 */
const PRESETS = [
  {
    id: 'chrome-win11',
    name: 'Chrome 141 · Windows 11',
    browser: 'chrome',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    uaBrands: [
      { brand: 'Google Chrome', version: '141' },
      { brand: 'Chromium', version: '141' },
      { brand: 'Not?A_Brand', version: '24' },
    ],
    uaFullVersion: '141.0.7390.66',
    platform: 'Win32',
    uaPlatform: 'Windows',
    uaPlatformVersion: '15.0.0',
    architecture: 'x86',
    bitness: '64',
    wow64: false,
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    languages: ['zh-CN', 'zh', 'en-US', 'en'],
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1032, colorDepth: 24, pixelDepth: 24, dpr: 1 },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    webgl: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
  },
  {
    id: 'chrome-win10',
    name: 'Chrome 140 · Windows 10',
    browser: 'chrome',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    uaBrands: [
      { brand: 'Google Chrome', version: '140' },
      { brand: 'Chromium', version: '140' },
      { brand: 'Not=A?Brand', version: '24' },
    ],
    uaFullVersion: '140.0.7339.82',
    platform: 'Win32',
    uaPlatform: 'Windows',
    uaPlatformVersion: '10.0.0',
    architecture: 'x86',
    bitness: '64',
    wow64: false,
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    languages: ['zh-CN', 'zh', 'en-US', 'en'],
    screen: { width: 2560, height: 1440, availWidth: 2560, availHeight: 1392, colorDepth: 24, pixelDepth: 24, dpr: 1 },
    hardwareConcurrency: 16,
    deviceMemory: 8,
    webgl: {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
  },
  {
    id: 'edge-win11',
    name: 'Edge 141 · Windows 11',
    browser: 'edge',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
    uaBrands: [
      { brand: 'Microsoft Edge', version: '141' },
      { brand: 'Chromium', version: '141' },
      { brand: 'Not?A_Brand', version: '24' },
    ],
    uaFullVersion: '141.0.3537.71',
    platform: 'Win32',
    uaPlatform: 'Windows',
    uaPlatformVersion: '15.0.0',
    architecture: 'x86',
    bitness: '64',
    wow64: false,
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    languages: ['zh-CN', 'zh', 'en-US', 'en'],
    screen: { width: 1920, height: 1200, availWidth: 1920, availHeight: 1152, colorDepth: 24, pixelDepth: 24, dpr: 1 },
    hardwareConcurrency: 12,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
  },
  {
    id: 'chrome-mac',
    name: 'Chrome 141 · macOS 14',
    browser: 'chrome',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    uaBrands: [
      { brand: 'Google Chrome', version: '141' },
      { brand: 'Chromium', version: '141' },
      { brand: 'Not?A_Brand', version: '24' },
    ],
    uaFullVersion: '141.0.7390.66',
    platform: 'MacIntel',
    uaPlatform: 'macOS',
    uaPlatformVersion: '14.6.1',
    architecture: 'arm',
    bitness: '64',
    wow64: false,
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    languages: ['zh-CN', 'zh', 'en-US', 'en'],
    screen: { width: 1728, height: 1117, availWidth: 1728, availHeight: 1117, colorDepth: 30, pixelDepth: 30, dpr: 2 },
    hardwareConcurrency: 10,
    deviceMemory: 8,
    webgl: {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
    },
  },
];

export const FINGERPRINT_IDS = PRESETS.map((preset) => preset.id);

function seedInt(seed) {
  const hex = createHash('sha256').update(String(seed)).digest('hex').slice(0, 12);
  return Number.parseInt(hex, 16);
}

/**
 * 取一份画像。传了 presetId 就用它，否则按 seed 稳定地挑一个 ——
 * 同一个会话每次启动拿到的必须是同一份，否则「刷新就变设备」本身就是特征。
 */
export function buildFingerprint(seed = 'default', presetId = '') {
  const wanted = PRESETS.find((preset) => preset.id === presetId);
  const hash = seedInt(seed);
  const preset = wanted ?? PRESETS[hash % PRESETS.length];
  const canvasSeed = (hash % 100000) + 1;
  const audioSeed = ((hash >> 8) % 100000) + 1;
  return {
    ...preset,
    screen: { ...preset.screen },
    languages: [...preset.languages],
    uaBrands: preset.uaBrands.map((item) => ({ ...item })),
    canvasSeed,
    audioSeed,
    seed: String(seed),
  };
}

/** 给界面/工具输出用的一行摘要。 */
export function fingerprintSummary(fp) {
  return `${fp.name} · ${fp.screen.width}×${fp.screen.height} · ${fp.hardwareConcurrency} 核 · ${fp.timezone}`;
}

/**
 * 页面启动前注入的补丁源码。
 *
 * 原则：只改「特征」，不改「行为」。所有 getter 都返回稳定值，同一会话内多次读取一致，
 * Canvas/Audio 噪声由 canvasSeed 决定 —— 随机到每次都不同反而更容易被识别。
 */
export function shimSource(fp) {
  return `(() => {
  if (window.__agentFingerprintApplied) return;
  try { Object.defineProperty(window, '__agentFingerprintApplied', { value: true }); } catch (_) { return; }
  const FP = ${JSON.stringify(fp)};

  const define = (target, prop, value) => {
    try {
      Object.defineProperty(target, prop, { get: () => value, configurable: true, enumerable: true });
    } catch (_) {}
  };
  const defineFn = (target, prop, fn) => {
    try {
      Object.defineProperty(target, prop, { value: fn, configurable: true, writable: true, enumerable: false });
    } catch (_) {}
  };

  // ── navigator ────────────────────────────────────────────────────────────
  const nav = window.navigator;
  define(nav, 'webdriver', false);
  define(nav, 'userAgent', FP.ua);
  define(nav, 'appVersion', FP.ua.replace(/^Mozilla\\//, ''));
  define(nav, 'appName', 'Netscape');
  define(nav, 'appCodeName', 'Mozilla');
  define(nav, 'platform', FP.platform);
  define(nav, 'vendor', FP.browser === 'edge' ? 'Google Inc.' : 'Google Inc.');
  define(nav, 'vendorSub', '');
  define(nav, 'productSub', '20030107');
  define(nav, 'product', 'Gecko');
  define(nav, 'language', FP.languages[0]);
  define(nav, 'languages', Object.freeze(FP.languages.slice()));
  define(nav, 'hardwareConcurrency', FP.hardwareConcurrency);
  define(nav, 'deviceMemory', FP.deviceMemory);
  define(nav, 'maxTouchPoints', 0);
  define(nav, 'doNotTrack', null);
  define(nav, 'onLine', true);
  define(nav, 'pdfViewerEnabled', true);

  // 插件列表：真实 Chrome 自带 5 个 PDF 相关插件，空列表是明显特征
  const pluginSpecs = [
    ['PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'],
    ['WebKit built-in PDF', 'internal-pdf-viewer', 'Portable Document Format'],
  ];
  const plugins = pluginSpecs.map(([name, filename, description]) => {
    const plugin = Object.create(Plugin.prototype);
    define(plugin, 'name', name);
    define(plugin, 'filename', filename);
    define(plugin, 'description', description);
    define(plugin, 'length', 1);
    return plugin;
  });
  const pluginArray = Object.create(PluginArray.prototype);
  plugins.forEach((plugin, index) => { pluginArray[index] = plugin; });
  define(pluginArray, 'length', plugins.length);
  defineFn(pluginArray, 'item', (index) => plugins[index] || null);
  defineFn(pluginArray, 'namedItem', (name) => plugins.find((p) => p.name === name) || null);
  define(nav, 'plugins', pluginArray);

  const mimeArray = Object.create(MimeTypeArray.prototype);
  define(mimeArray, 'length', 2);
  defineFn(mimeArray, 'item', () => null);
  defineFn(mimeArray, 'namedItem', () => null);
  define(nav, 'mimeTypes', mimeArray);

  // 网络信息：headless / 无 connection 的对象同样是特征
  define(nav, 'connection', {
    effectiveType: '4g',
    rtt: 50,
    downlink: 10,
    downlinkMax: Infinity,
    saveData: false,
    type: 'wifi',
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
  });

  // ── UA Client Hints ─────────────────────────────────────────────────────
  const brands = FP.uaBrands;
  const fullVersionList = brands.map((item) => ({
    brand: item.brand,
    version: item.brand === 'Not?A_Brand' || item.brand === 'Not=A?Brand' ? '24.0.0.0' : FP.uaFullVersion,
  }));
  const uaData = {
    brands: brands.map((item) => ({ brand: item.brand, version: item.version })),
    mobile: false,
    platform: FP.uaPlatform,
    getHighEntropyValues: (hints) =>
      Promise.resolve({
        architecture: FP.architecture,
        bitness: FP.bitness,
        brands: brands.map((item) => ({ brand: item.brand, version: item.version })),
        fullVersionList,
        mobile: false,
        model: '',
        platform: FP.uaPlatform,
        platformVersion: FP.uaPlatformVersion,
        uaFullVersion: FP.uaFullVersion,
        wow64: FP.wow64,
        ...(Array.isArray(hints) ? {} : {}),
      }),
    toJSON() {
      return { brands: uaData.brands, mobile: false, platform: uaData.platform };
    },
  };
  define(nav, 'userAgentData', uaData);

  // ── screen / window 尺寸关系 ─────────────────────────────────────────────
  const screenProxy = window.screen;
  define(screenProxy, 'width', FP.screen.width);
  define(screenProxy, 'height', FP.screen.height);
  define(screenProxy, 'availWidth', FP.screen.availWidth);
  define(screenProxy, 'availHeight', FP.screen.availHeight);
  define(screenProxy, 'colorDepth', FP.screen.colorDepth);
  define(screenProxy, 'pixelDepth', FP.screen.pixelDepth);
  define(window, 'devicePixelRatio', FP.screen.dpr);

  // 真实浏览器：外框比视口大（工具栏/地址栏），这里补上差值
  const frameH = 87;
  const frameW = 16;
  try {
    const innerW = window.innerWidth;
    const innerH = window.innerHeight;
    define(window, 'outerWidth', innerW + frameW);
    define(window, 'outerHeight', innerH + frameH);
    define(window, 'screenX', 0);
    define(window, 'screenY', 0);
  } catch (_) {}

  // ── WebGL ───────────────────────────────────────────────────────────────
  const patchGL = (proto) => {
    if (!proto) return;
    const original = proto.getParameter;
    defineFn(proto, 'getParameter', function (parameter) {
      if (parameter === 37445) return FP.webgl.vendor;      // UNMASKED_VENDOR_WEBGL
      if (parameter === 37446) return FP.webgl.renderer;    // UNMASKED_RENDERER_WEBGL
      if (parameter === 7936) return FP.webgl.vendor;       // VENDOR
      if (parameter === 7937) return FP.webgl.renderer;     // RENDERER
      return original.call(this, parameter);
    });
  };
  patchGL(window.WebGLRenderingContext && window.WebGLRenderingContext.prototype);
  patchGL(window.WebGL2RenderingContext && window.WebGL2RenderingContext.prototype);

  // ── Canvas：确定性微噪声（同种子 → 同结果，刷新不变） ────────────────────
  const noiseAt = (x, y, seed) => {
    let h = (x * 374761393 + y * 668265263 + seed * 2246822519) | 0;
    h = (h ^ (h >>> 13)) * 1274126177;
    return ((h ^ (h >>> 16)) & 0xff) / 255;
  };
  const tweakPixels = (data, width, seed) => {
    for (let i = 0; i < data.length; i += 4) {
      const px = (i / 4) % width;
      const py = Math.floor(i / 4 / width);
      const delta = Math.round((noiseAt(px, py, seed) - 0.5) * 2);
      if (delta === 0) continue;
      data[i] = Math.max(0, Math.min(255, data[i] + delta));
      data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + delta));
      data[i + 2] = Math.max(0, Math.min(255, data[i + 2] + delta));
    }
  };
  try {
    const canvasProto = HTMLCanvasElement.prototype;
    const originalGetContext = canvasProto.getContext;
    defineFn(canvasProto, 'getContext', function (type, ...rest) {
      const context = originalGetContext.call(this, type, ...rest);
      if (context && /2d/i.test(String(type)) && !context.__agentPatched) {
        try { Object.defineProperty(context, '__agentPatched', { value: true }); } catch (_) {}
        const originalGetImageData = context.getImageData;
        defineFn(context, 'getImageData', function (x, y, w, h) {
          const image = originalGetImageData.call(this, x, y, w, h);
          try { tweakPixels(image.data, Math.max(1, w), FP.canvasSeed); } catch (_) {}
          return image;
        });
      }
      return context;
    });
    const originalToDataURL = canvasProto.toDataURL;
    defineFn(canvasProto, 'toDataURL', function (...args) {
      try {
        const ctx = originalGetContext.call(this, '2d');
        if (ctx && this.width > 0 && this.height > 0) {
          const image = ctx.getImageData(0, 0, this.width, this.height);
          tweakPixels(image.data, this.width, FP.canvasSeed);
          ctx.putImageData(image, 0, 0);
        }
      } catch (_) {}
      return originalToDataURL.apply(this, args);
    });
  } catch (_) {}

  // ── Audio：频域微噪声 ───────────────────────────────────────────────────
  try {
    const analyserProto = window.AnalyserNode && window.AnalyserNode.prototype;
    if (analyserProto && analyserProto.getFloatFrequencyData) {
      const originalFloat = analyserProto.getFloatFrequencyData;
      defineFn(analyserProto, 'getFloatFrequencyData', function (array) {
        originalFloat.call(this, array);
        for (let i = 0; i < array.length; i += 1) {
          array[i] += noiseAt(i, 7, FP.audioSeed) * 0.02 - 0.01;
        }
      });
    }
  } catch (_) {}

  // ── 时区（CDP 也会覆盖，这里兜住 iframe 与 worker 场景） ─────────────────
  try {
    const DateTimeFormat = Intl.DateTimeFormat;
    const originalResolved = DateTimeFormat.prototype.resolvedOptions;
    defineFn(DateTimeFormat.prototype, 'resolvedOptions', function () {
      const options = originalResolved.call(this);
      try { options.timeZone = FP.timezone; } catch (_) {}
      return options;
    });
  } catch (_) {}

  // ── window.chrome：真实 Chrome 必有，宿主环境里通常是残缺的 ───────────────
  if (!window.chrome || typeof window.chrome !== 'object') {
    try { window.chrome = {}; } catch (_) {}
  }
  try {
    if (!window.chrome.runtime) window.chrome.runtime = {};
    if (!window.chrome.loadTimes) {
      window.chrome.loadTimes = function () {
        return {
          requestTime: Date.now() / 1000,
          startLoadTime: Date.now() / 1000,
          commitLoadTime: Date.now() / 1000,
          finishDocumentLoadTime: 0,
          finishLoadTime: 0,
          firstPaintTime: 0,
          firstPaintAfterLoadTime: 0,
          navigationType: 'Other',
          wasFetchedViaSpdy: true,
          wasNpnNegotiated: true,
          npnNegotiatedProtocol: 'h2',
          wasAlternateProtocolAvailable: false,
          connectionInfo: 'h2',
        };
      };
    }
    if (!window.chrome.csi) {
      window.chrome.csi = function () {
        return { onloadT: Date.now(), startE: Date.now(), pageT: 1000, tran: 15 };
      };
    }
    if (!window.chrome.app) {
      window.chrome.app = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null,
        getIsInstalled: () => false,
        runningState: () => 'cannot_run',
      };
    }
  } catch (_) {}

  // ── Permissions：宿主默认 denied，真实浏览器是 prompt ─────────────────────
  try {
    const permissions = nav.permissions;
    if (permissions && permissions.query) {
      const originalQuery = permissions.query.bind(permissions);
      defineFn(permissions, 'query', (descriptor) =>
        originalQuery(descriptor).then(
          (status) => {
            try {
              if (status && status.state === 'denied' && descriptor && descriptor.name !== 'geolocation') {
                Object.defineProperty(status, 'state', { get: () => 'prompt', configurable: true });
              }
            } catch (_) {}
            return status;
          },
          () => ({ state: 'prompt', onchange: null }),
        ),
      );
    }
  } catch (_) {}
})();`;
}

/**
 * 把画像应用到某个 guest webContents。
 *
 * @returns {{ ok: boolean, error?: string, detach: () => void }}
 */
export function applyFingerprint(guest, fp) {
  let attached = false;
  let scriptId = null;

  const send = (method, params) => {
    try {
      return guest.debugger.sendCommand(method, params);
    } catch {
      return Promise.resolve(undefined);
    }
  };

  const pushScript = async () => {
    try {
      if (scriptId) {
        await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId });
        scriptId = null;
      }
      const result = await send('Page.addScriptToEvaluateOnNewDocument', { source: shimSource(fp) });
      scriptId = result?.identifier ?? null;
    } catch {
      /* 页面已销毁：下次导航会重来 */
    }
  };

  const applyEmulation = async () => {
    await send('Network.setUserAgentOverride', {
      userAgent: fp.ua,
      acceptLanguage: fp.languages.join(','),
      platform: fp.platform,
      userAgentMetadata: {
        brands: fp.uaBrands,
        fullVersionList: fp.uaBrands.map((item) => ({
          brand: item.brand,
          version: /^Not/.test(item.brand) ? '24.0.0.0' : fp.uaFullVersion,
        })),
        fullVersion: fp.uaFullVersion,
        platform: fp.uaPlatform,
        platformVersion: fp.uaPlatformVersion,
        architecture: fp.architecture,
        model: '',
        mobile: false,
        bitness: fp.bitness,
        wow64: fp.wow64,
      },
    });
    await send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone });
    await send('Emulation.setLocaleOverride', { locale: fp.locale }).catch(() => {});
  };

  try {
    if (!guest.debugger.isAttached()) {
      guest.debugger.attach('1.3');
      attached = true;
    }
    void send('Page.enable');
    void applyEmulation();
    void pushScript();
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error), detach: () => {} };
  }

  // 跨站导航会换渲染进程：每次开始加载都重新下发脚本与时区
  const onStartLoading = () => {
    void pushScript();
    void send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone });
  };
  guest.on('did-start-loading', onStartLoading);

  const detach = () => {
    try {
      guest.removeListener('did-start-loading', onStartLoading);
    } catch {}
    if (attached) {
      try {
        guest.debugger.detach();
      } catch {}
    }
  };

  return { ok: true, detach };
}
