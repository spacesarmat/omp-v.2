import { render } from 'preact';
import { App } from './App';
// Stylesheet order (plan Task 1.5): tokens + base first (styles.css
// @imports tokens.css), then platform overrides (desktop, tv). Single
// entry point; file structure per client TZ section 5.1.
import './styles/styles.css';
import './styles/desktop.css';
import './styles/tv.css';

// Platform gate (plan decision 4): one bundle without template forks
// (client TZ criteria). Hosts may pass the platform via ?platform= or
// override it through the Phase 2+ bridge. Allowlist: mobile|desktop|tv,
// default mobile (splash TZ section 2 platform matrix).
type Platform = 'mobile' | 'desktop' | 'tv';

function detectPlatform(): Platform {
  const requested = new URLSearchParams(window.location.search).get('platform');
  if (requested === 'mobile' || requested === 'desktop' || requested === 'tv') {
    return requested;
  }
  return 'mobile';
}

document.documentElement.dataset.ompPlatform = detectPlatform();

const root = document.getElementById('root');
if (root) {
  render(<App />, root);
}