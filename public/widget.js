/*!
 * Norra Scores Drop-In Live Score Widget SDK v1.0.0
 * Usage:
 *   <div class="norra-scores-widget"
 *        data-api-key="YOUR_API_KEY"
 *        data-theme="dark"
 *        data-league="eng.1"
 *        data-status="all"
 *        data-height="680"></div>
 *   <script src="https://scores.mynorra.xyz/widget.js" async></script>
 */
(function (global) {
    'use strict';

    var currentScript = document.currentScript;
    var defaultOrigin = 'https://scores.mynorra.xyz';
    try {
        if (currentScript && currentScript.src) {
            defaultOrigin = new URL(currentScript.src).origin;
        } else if (global.location && /^https?:/.test(global.location.protocol)) {
            defaultOrigin = global.location.origin;
        }
    } catch (_) {}

    function buildEmbedUrl(el, origin) {
        var params = new URLSearchParams();
        var map = {
            apiKey: 'api_key',
            offering: 'offering',
            mode: 'offering',
            theme: 'theme',
            league: 'league',
            status: 'status',
            date: 'date',
            accent: 'accent',
            brand: 'brand',
            compact: 'compact',
            hideHeader: 'hideHeader',
            hideBranding: 'hideBranding',
            refresh: 'refresh'
        };
        for (var dataKey in map) {
            if (!Object.prototype.hasOwnProperty.call(map, dataKey)) continue;
            var val = el.dataset ? el.dataset[dataKey] : null;
            if (val !== undefined && val !== null && String(val).trim() !== '') {
                params.set(map[dataKey], String(val).trim());
            }
        }
        return origin.replace(/\/+$/, '') + '/embed/scores?' + params.toString();
    }

    function mountOne(container, opts) {
        if (!container || container.getAttribute('data-norra-mounted') === '1') return null;
        container.setAttribute('data-norra-mounted', '1');

        var origin = (opts && opts.origin) || container.getAttribute('data-origin') || defaultOrigin;
        var height = parseInt(container.getAttribute('data-height') || (opts && opts.height) || '680', 10);
        if (!isFinite(height) || height < 280) height = 680;
        var autoResize = container.getAttribute('data-auto-resize') === 'true';
        var theme = (container.getAttribute('data-theme') || 'dark').toLowerCase();

        var iframe = document.createElement('iframe');
        iframe.src = buildEmbedUrl(container, origin);
        iframe.title = container.getAttribute('data-brand') || 'Norra Scores Live Football Widget';
        iframe.loading = 'lazy';
        iframe.setAttribute('frameborder', '0');
        iframe.setAttribute('allowfullscreen', 'true');
        iframe.style.width = '100%';
        iframe.style.height = height + 'px';
        iframe.style.border = theme === 'light' ? '1px solid rgba(15,23,42,0.12)' : '1px solid rgba(148,163,184,0.18)';
        iframe.style.borderRadius = container.getAttribute('data-radius') || '12px';
        iframe.style.display = 'block';
        iframe.style.background = theme === 'light' ? '#f8fafc' : '#0b1120';
        iframe.style.overflow = 'hidden';

        container.innerHTML = '';
        container.appendChild(iframe);

        if (autoResize) {
            global.addEventListener('message', function (ev) {
                if (!ev || !ev.data || ev.data.type !== 'norra-embed-resize') return;
                if (ev.source !== iframe.contentWindow) return;
                var nextH = parseInt(ev.data.height, 10);
                if (isFinite(nextH) && nextH >= 320 && nextH <= 2400) {
                    iframe.style.height = nextH + 'px';
                }
            });
        }
        return iframe;
    }

    function mountAll(root) {
        var scope = root || document;
        var nodes = scope.querySelectorAll('.norra-scores-widget, #norra-livescore-widget');
        var mounted = [];
        for (var i = 0; i < nodes.length; i++) {
            var frame = mountOne(nodes[i]);
            if (frame) mounted.push(frame);
        }
        return mounted;
    }

    global.NorraScoresWidget = {
        version: '1.0.0',
        mount: mountAll,
        mountOne: mountOne
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { mountAll(); });
    } else {
        mountAll();
    }
})(window);
