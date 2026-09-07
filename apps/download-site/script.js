// Always-current downloads: read the GitHub Releases API at load time rather than hardcoding a
// version or filename anywhere on this page. `releases/latest` always points at whatever the
// `.github/workflows/release.yml` CI job most recently tagged and published — this page needs no
// edits, ever, when a new version ships. (Until the repo is public and a release exists, this call
// 404s — handled explicitly below, not left as an infinite spinner.)
const REPO = 'Baurenz/LowScramble-public';
const API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const REPO_URL = `https://github.com/${REPO}`;

const ICONS = {
  windows:
    '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 5.5 10.5 4.4V11H3V5.5Zm8.5-1.2L21 3v8H11.5V4.3ZM3 12h7.5v6.5L3 17.4V12Zm8.5 0H21v8l-9.5-1.4V12Z"/></svg>',
  apple:
    '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16.7 12.7c0-2.6 2.1-3.9 2.2-4-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9-1.7 0-3.3 1-4.2 2.6-1.8 3.1-.5 7.7 1.3 10.2.9 1.2 1.9 2.6 3.3 2.6 1.3-.1 1.8-.9 3.4-.9s2 .9 3.4.8c1.4 0 2.3-1.3 3.2-2.5.9-1.3 1.3-2.6 1.3-2.7-.1 0-2.9-1.1-2.9-4.1ZM14 4.6c.7-.9 1.2-2.1 1.1-3.3-1.1 0-2.4.7-3.1 1.6-.7.8-1.3 2-1.1 3.2 1.2.1 2.4-.6 3.1-1.5Z"/></svg>',
  linux:
    '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c1.4 0 2.4 1.4 2.4 3.2 0 1-.3 1.7-.7 2.4.6.4 1.3 1.2 1.3 2.4 0 .6-.2 1-.4 1.4.9.6 2.4 2 2.4 4.4 0 3-2.4 6.2-7 6.2s-7-3.2-7-6.2c0-2.4 1.5-3.8 2.4-4.4-.2-.4-.4-.8-.4-1.4 0-1.2.7-2 1.3-2.4-.4-.7-.7-1.4-.7-2.4C9.6 3.4 10.6 2 12 2Z"/></svg>',
};

function detectPlatform() {
  const ua = navigator.userAgent;
  if (/Win/i.test(ua)) return { os: 'windows', label: 'Windows' };
  if (/Mac/i.test(ua)) return { os: 'mac', label: 'macOS' };
  if (/Linux|X11/i.test(ua) && !/Android/i.test(ua)) return { os: 'linux', label: 'Linux' };
  return { os: 'windows', label: 'Windows' }; // most common fallback
}

/** Chromium-only; Safari/Firefox have no equivalent, so this stays best-effort. */
async function detectAppleSilicon() {
  try {
    const uaData = navigator.userAgentData;
    if (!uaData) return true; // assume the now-common case; the "Intel" chip link is always shown too
    const hints = await uaData.getHighEntropyValues(['architecture']);
    return hints.architecture !== 'x86';
  } catch {
    return true;
  }
}

/** Filters out the auto-updater's own artifacts (zip/yml/blockmap) — those aren't for a human to click. */
function isHumanAsset(name) {
  return /\.(exe|dmg|AppImage|deb)$/i.test(name);
}

function classify(name) {
  if (/\.exe$/i.test(name)) return { os: 'windows', arch: 'x64', kind: 'Installer' };
  if (/\.dmg$/i.test(name)) {
    return { os: 'mac', arch: /arm64/i.test(name) ? 'arm64' : 'x64', kind: 'Disk image' };
  }
  if (/\.AppImage$/i.test(name)) return { os: 'linux', arch: 'x64', kind: 'AppImage — auto-updates' };
  if (/\.deb$/i.test(name)) return { os: 'linux', arch: 'x64', kind: 'Debian/Ubuntu package' };
  return { os: 'unknown', arch: '', kind: '' };
}

function formatBytes(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function setPrimaryButton({ label, sub, href, icon, disabled }) {
  const btn = document.getElementById('primary-download');
  document.getElementById('primary-label').textContent = label;
  document.getElementById('primary-sub').textContent = sub || ' ';
  document.getElementById('primary-icon').innerHTML = icon || '';
  if (href) {
    btn.onclick = () => window.location.assign(href);
  }
  btn.disabled = Boolean(disabled);
}

function renderNotReleasedYet() {
  setPrimaryButton({
    label: 'Not released yet',
    sub: 'Check the repo for build status',
    icon: ICONS.windows,
    disabled: true,
  });
  document.getElementById('cta-note').textContent =
    "No public release exists yet — LowScramble is still in pre-release prep.";
  document.getElementById('other-platforms').innerHTML = `
    <a class="chip" href="${REPO_URL}" target="_blank" rel="noopener">View the source on GitHub</a>
  `;
  document.getElementById('asset-list').innerHTML = `<p class="muted">
    No release has been published yet. Once one exists, every build (Windows, macOS, Linux) will
    be listed here automatically — this page reads the GitHub Releases API at load time, nothing
    here is hardcoded.
  </p>`;
}

function renderAssets(release, preferredArm64) {
  const assets = (release.assets || []).filter((a) => isHumanAsset(a.name));
  const version = release.tag_name?.replace(/^v/, '') || release.name || 'latest';
  const publishedDate = release.published_at
    ? new Date(release.published_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : '';

  const { os } = detectPlatform();
  const byOs = { windows: [], mac: [], linux: [] };
  for (const asset of assets) {
    const c = classify(asset.name);
    if (byOs[c.os]) byOs[c.os].push({ ...asset, ...c });
  }

  // Primary button: best match for the detected platform.
  let primary = byOs[os]?.[0];
  if (os === 'mac' && byOs.mac.length > 1) {
    primary = byOs.mac.find((a) => (a.arch === 'arm64') === preferredArm64) || byOs.mac[0];
  }
  if (os === 'linux') {
    primary = byOs.linux.find((a) => /AppImage/i.test(a.name)) || byOs.linux[0];
  }

  if (primary) {
    const osLabel = { windows: 'Windows', mac: 'macOS', linux: 'Linux' }[os];
    setPrimaryButton({
      label: `Download for ${osLabel}`,
      sub: `v${version} · ${formatBytes(primary.size)}${primary.arch === 'arm64' ? ' · Apple Silicon' : ''}`,
      href: primary.browser_download_url,
      icon: ICONS[os === 'mac' ? 'apple' : os] || ICONS.windows,
    });
    document.getElementById('cta-note').textContent = publishedDate
      ? `Released ${publishedDate} · auto-detected your platform, or pick one below`
      : 'Auto-detected your platform, or pick one below';
  } else {
    setPrimaryButton({
      label: 'No build for your platform',
      sub: 'See all builds below',
      icon: ICONS.windows,
      disabled: true,
    });
  }

  // "Other platforms" chip row — everything that isn't the primary pick.
  const chips = [];
  for (const [osKey, list] of Object.entries(byOs)) {
    for (const asset of list) {
      if (primary && asset.browser_download_url === primary.browser_download_url) continue;
      const label =
        osKey === 'mac'
          ? `macOS (${asset.arch === 'arm64' ? 'Apple Silicon' : 'Intel'})`
          : osKey === 'linux'
            ? /AppImage/i.test(asset.name)
              ? 'Linux (AppImage)'
              : 'Linux (.deb)'
            : 'Windows';
      chips.push(`<a class="chip" href="${asset.browser_download_url}">${label}</a>`);
    }
  }
  document.getElementById('other-platforms').innerHTML = chips.join('');

  // Full asset table.
  const rows = assets
    .map(
      (a) => `
    <div class="asset-row">
      <div>
        <div class="name">${a.name}</div>
        <div class="meta">${classify(a.name).kind}</div>
      </div>
      <div style="display:flex;align-items:center;gap:14px">
        <span class="meta">${formatBytes(a.size)}</span>
        <a href="${a.browser_download_url}">Download</a>
      </div>
    </div>`,
    )
    .join('');
  document.getElementById('asset-list').innerHTML =
    rows || '<p class="muted">No downloadable builds in the latest release.</p>';
}

async function init() {
  const { os } = detectPlatform();
  setPrimaryButton({
    label: `Checking latest release…`,
    sub: `Detected: ${os === 'mac' ? 'macOS' : os === 'linux' ? 'Linux' : 'Windows'}`,
    icon: ICONS[os === 'mac' ? 'apple' : os] || ICONS.windows,
    disabled: true,
  });

  const preferredArm64 = await detectAppleSilicon();

  try {
    const res = await fetch(API_URL, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub API responded ${res.status}`);
    const release = await res.json();
    renderAssets(release, preferredArm64);
  } catch (err) {
    console.warn('[lowscramble-site] no release available yet:', err);
    renderNotReleasedYet();
  }
}

// ── install tabs ─────────────────────────────────────────────────────────
for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.tab')) t.setAttribute('aria-selected', 'false');
    tab.setAttribute('aria-selected', 'true');
    const target = tab.dataset.tab;
    for (const panel of document.querySelectorAll('.tab-panel')) {
      panel.classList.toggle('is-hidden', panel.dataset.panel !== target);
    }
  });
}

init();
