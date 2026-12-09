// The network's bar and footer on Sources' pages (served at /frame.js, so the pages' CSP keeps script-src 'self' with
// no inline script). Codex's smoke of 12-09: the masthead had no navigation and the page ended with no footer.
(function () {
    function start() {
        if (window.OpenVibeNavbar) window.OpenVibeNavbar.init({ service: 'sources' });
        if (window.OpenVibeFooter && document.getElementById('ov-footer')) window.OpenVibeFooter.init({ service: 'sources', variant: 'compact', mount: '#ov-footer', structuredData: false });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();
