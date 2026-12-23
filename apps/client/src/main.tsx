// Runtime API polyfills (Chromium 53) must EXECUTE before any app or
// dependency module code: inside the single classic IIFE chunk execution
// order follows import order, so this import is intentionally the very
// first one (Greptile PR#72: module-level built-in calls in future
// dependencies would otherwise run before the polyfills load).
import './polyfills';
import { render } from 'preact';
import { App } from './App';
// Stylesheet order (plan Task 1.5): tokens + base first (styles.css
// @imports tokens.css), then platform overrides (desktop, tv). Single
// entry point; file structure per client TZ section 5.1.
import './styles/styles.css';
import './styles/desktop.css';
import './styles/tv.css';

// Platform gate (splash plan decision 4; app shell plan Task 1): one
// bundle without template forks (client TZ criteria). Hosts may pass the
// platform via ?platform= or override it through the Phase 2+ bridge.
// Canonical parser lives in ./platform/platform (moved from here, behavior
// unchanged). Allowlist: mobile|desktop|tv, default mobile (splash TZ
// section 2 platform matrix). Parsed once here (app shell plan Task 8):
// the value drives both the CSS gate attribute and the App/Shell props.
import { parsePlatform } from './platform/platform';

const platform = parsePlatform(window.location.search);
document.documentElement.dataset.ompPlatform = platform;

const root = document.getElementById('root');
if (root) {
  render(<App platform={platform} />, root);
}